package service

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/license"
)

type failingPolicyRepo struct {
	*MemoryRepository
	failPolicyTenant string
	failListAccount  bool
}

func (r *failingPolicyRepo) GetSecurityPolicyByTenantID(ctx context.Context, tenantID string) (SecurityPolicy, error) {
	if tenantID == r.failPolicyTenant {
		return SecurityPolicy{}, errors.New("simulated policy read failure")
	}
	return r.MemoryRepository.GetSecurityPolicyByTenantID(ctx, tenantID)
}

func (r *failingPolicyRepo) ListMembershipsByAccount(ctx context.Context, accountID string) ([]Member, error) {
	if r.failListAccount {
		return nil, errors.New("simulated membership list failure")
	}
	return r.MemoryRepository.ListMembershipsByAccount(ctx, accountID)
}

func TestEffectiveSessionLifetimesMultiTenantDeterminism(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	const (
		baseIdle = 30 * 24 * time.Hour
		baseMax  = 90 * 24 * time.Hour
	)

	t.Run("enterprise mode disabled preserves deployment defaults", func(t *testing.T) {
		repo := NewMemoryRepository()
		svc := New(repo, Config{
			Enterprise:         config.EnterpriseConfig{Mode: false},
			SessionTTL:         baseIdle,
			SessionMaxLifetime: baseMax,
		}, Options{})
		idle, maxLife, err := svc.EffectiveSessionLifetimes(ctx, "acct_1", []string{"tenant_strict"}, baseIdle, baseMax)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if idle != baseIdle || maxLife != baseMax {
			t.Fatalf("got (%s, %s), want (%s, %s)", idle, maxLife, baseIdle, baseMax)
		}
	})

	t.Run("strictest cap wins across both tenant insertion and slice orders", func(t *testing.T) {
		for _, tc := range []struct {
			name        string
			insertOrder [][2]string // [tenantID, hours: "720" or "1" or ""]
			argOrder    []string
		}{
			{
				name:        "standard_before_strict",
				insertOrder: [][2]string{{"tenant_aaa_std", "720"}, {"tenant_zzz_strict", "1"}},
				argOrder:    []string{"tenant_aaa_std", "tenant_zzz_strict"},
			},
			{
				name:        "strict_before_standard",
				insertOrder: [][2]string{{"tenant_zzz_strict", "1"}, {"tenant_aaa_std", "720"}},
				argOrder:    []string{"tenant_zzz_strict", "tenant_aaa_std"},
			},
			{
				name:        "no_policy_primary_plus_strict_membership",
				insertOrder: [][2]string{{"tenant_aaa_no_pol", ""}, {"tenant_zzz_strict", "1"}},
				argOrder:    []string{"tenant_aaa_no_pol"},
			},
			{
				name:        "strict_lexicographically_first_plus_standard_second",
				insertOrder: [][2]string{{"tenant_aaa_strict", "1"}, {"tenant_zzz_std", "720"}},
				argOrder:    []string{"tenant_zzz_std"},
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
				repo := NewMemoryRepository()
				for i, entry := range tc.insertOrder {
					tid := entry[0]
					org, err := repo.EnsureOrganization(ctx, tid, "org-"+tid, "Org "+tid, "")
					if err != nil {
						t.Fatalf("EnsureOrganization(%s): %v", tid, err)
					}
					if entry[1] != "" {
						hours := 720
						if entry[1] == "1" {
							hours = 1
						}
						if _, err := repo.UpsertSecurityPolicy(ctx, SecurityPolicy{
							OrgID:              org.ID,
							TenantID:           tid,
							MaxSessionTTLHours: hours,
							AuditRetentionDays: 365,
						}); err != nil {
							t.Fatalf("UpsertSecurityPolicy(%s): %v", tid, err)
						}
					}
					if _, err := repo.UpsertMembership(ctx, Member{
						ID:        "mem_" + tc.name + "_" + string(rune('a'+i)),
						OrgID:     org.ID,
						TenantID:  tid,
						AccountID: "acct_multi",
						Role:      RoleMember,
						Status:    MemberStatusActive,
					}); err != nil {
						t.Fatalf("UpsertMembership(%s): %v", tid, err)
					}
				}
				svc := New(repo, Config{
					Enterprise:         config.EnterpriseConfig{Mode: true},
					SessionTTL:         baseIdle,
					SessionMaxLifetime: baseMax,
				}, Options{})
				idle, maxLife, err := svc.EffectiveSessionLifetimes(ctx, "acct_multi", tc.argOrder, baseIdle, baseMax)
				if err != nil {
					t.Fatalf("EffectiveSessionLifetimes: %v", err)
				}
				if idle != time.Hour || maxLife != time.Hour {
					t.Fatalf("got (%s, %s), want (1h, 1h)", idle, maxLife)
				}
			})
		}
	})

	t.Run("shorter deployment idle TTL preserved while absolute max lifetime honors policy", func(t *testing.T) {
		repo := NewMemoryRepository()
		org, err := repo.EnsureOrganization(ctx, "tenant_24h", "org-24h", "Org 24h", "")
		if err != nil {
			t.Fatal(err)
		}
		if _, err := repo.UpsertSecurityPolicy(ctx, SecurityPolicy{
			OrgID:              org.ID,
			TenantID:           "tenant_24h",
			MaxSessionTTLHours: 24,
			AuditRetentionDays: 365,
		}); err != nil {
			t.Fatal(err)
		}
		svc := New(repo, Config{
			Enterprise:         config.EnterpriseConfig{Mode: true},
			SessionTTL:         2 * time.Hour,
			SessionMaxLifetime: baseMax,
		}, Options{})
		idle, maxLife, err := svc.EffectiveSessionLifetimes(ctx, "", []string{"tenant_24h"}, 2*time.Hour, baseMax)
		if err != nil {
			t.Fatalf("EffectiveSessionLifetimes: %v", err)
		}
		if idle != 2*time.Hour || maxLife != 24*time.Hour {
			t.Fatalf("got (%s, %s), want (2h, 24h)", idle, maxLife)
		}
	})

	t.Run("offboarded strict membership does not cap active standard tenant", func(t *testing.T) {
		repo := NewMemoryRepository()
		orgStd, _ := repo.EnsureOrganization(ctx, "tenant_std", "org-std", "Std", "")
		orgStrict, _ := repo.EnsureOrganization(ctx, "tenant_strict", "org-strict", "Strict", "")
		_, _ = repo.UpsertSecurityPolicy(ctx, SecurityPolicy{OrgID: orgStrict.ID, TenantID: "tenant_strict", MaxSessionTTLHours: 1, AuditRetentionDays: 365})
		_, _ = repo.UpsertMembership(ctx, Member{ID: "m_std", OrgID: orgStd.ID, TenantID: "tenant_std", AccountID: "acct_1", Role: RoleMember, Status: MemberStatusActive})
		_, _ = repo.UpsertMembership(ctx, Member{ID: "m_strict", OrgID: orgStrict.ID, TenantID: "tenant_strict", AccountID: "acct_1", Role: RoleMember, Status: MemberStatusOffboarded})

		svc := New(repo, Config{Enterprise: config.EnterpriseConfig{Mode: true}, SessionTTL: baseIdle, SessionMaxLifetime: baseMax}, Options{})
		idle, maxLife, err := svc.EffectiveSessionLifetimes(ctx, "acct_1", []string{"tenant_std"}, baseIdle, baseMax)
		if err != nil {
			t.Fatalf("EffectiveSessionLifetimes: %v", err)
		}
		if idle != baseIdle || maxLife != baseMax {
			t.Fatalf("got (%s, %s), want (%s, %s)", idle, maxLife, baseIdle, baseMax)
		}
	})

	t.Run("repository errors fail closed instead of falling back to 30d", func(t *testing.T) {
		base := NewMemoryRepository()
		svc := New(&failingPolicyRepo{MemoryRepository: base, failPolicyTenant: "tenant_err"}, Config{
			Enterprise:         config.EnterpriseConfig{Mode: true},
			SessionTTL:         baseIdle,
			SessionMaxLifetime: baseMax,
		}, Options{})
		if _, _, err := svc.EffectiveSessionLifetimes(ctx, "", []string{"tenant_err"}, baseIdle, baseMax); err == nil {
			t.Fatal("expected policy read error to fail closed")
		}
		svc2 := New(&failingPolicyRepo{MemoryRepository: base, failListAccount: true}, Config{
			Enterprise:         config.EnterpriseConfig{Mode: true},
			SessionTTL:         baseIdle,
			SessionMaxLifetime: baseMax,
		}, Options{})
		if _, _, err := svc2.EffectiveSessionLifetimes(ctx, "acct_err", nil, baseIdle, baseMax); err == nil {
			t.Fatal("expected membership list error to fail closed")
		}
	})
}

func TestMemoryRepositoryProvisionSSOSessionMultiTenantStrictCap(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	fixedNow := time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC)

	repo := NewMemoryRepository()
	repo.SetClock(func() time.Time { return fixedNow })

	orgStd, _ := repo.EnsureOrganization(ctx, "tenant_std", "org-std", "Standard", "")
	orgStrict, _ := repo.EnsureOrganization(ctx, "tenant_strict", "org-strict", "Strict", "")
	_, _ = repo.UpsertSecurityPolicy(ctx, SecurityPolicy{OrgID: orgStd.ID, TenantID: "tenant_std", MaxSessionTTLHours: 720, AuditRetentionDays: 365})
	_, _ = repo.UpsertSecurityPolicy(ctx, SecurityPolicy{OrgID: orgStrict.ID, TenantID: "tenant_strict", MaxSessionTTLHours: 1, AuditRetentionDays: 365})

	repo.SeedAccount("tenant_std", "acct_sso", "actor_std", "sso-multi@example.com", "SSO Multi")
	_, _ = repo.UpsertMembership(ctx, Member{
		ID: "mem_std", OrgID: orgStd.ID, TenantID: "tenant_std", AccountID: "acct_sso",
		ActorID: "actor_std", Email: "sso-multi@example.com", Role: RoleMember, Status: MemberStatusActive, SeatOccupied: true,
	})
	_, _ = repo.UpsertMembership(ctx, Member{
		ID: "mem_strict", OrgID: orgStrict.ID, TenantID: "tenant_strict", AccountID: "acct_sso",
		Email: "sso-multi@example.com", Role: RoleMember, Status: MemberStatusActive, SeatOccupied: true,
	})

	res, err := repo.ProvisionSSOSessionTx(ctx, ProvisionSSOSessionTxParams{
		OrgID:              orgStd.ID,
		TenantID:           "tenant_std",
		ProviderID:         "prov_1",
		Subject:            "sub_1",
		Email:              "sso-multi@example.com",
		EmailVerified:      true,
		DisplayName:        "SSO Multi",
		MappedRole:         RoleMember,
		SeatCap:            10,
		AllowNewSeats:      true,
		SessionTokenHash:   make([]byte, 32),
		SessionExpiresAt:   fixedNow.Add(30 * 24 * time.Hour),
		SessionMaxLifetime: 30 * 24 * time.Hour,
		Audit:              AppendAuditInput{Category: "auth", Action: "auth.sso_login", Outcome: "success", Severity: "info"},
	})
	if err != nil {
		t.Fatalf("ProvisionSSOSessionTx: %v", err)
	}
	wantExpiry := fixedNow.Add(time.Hour)
	if !res.ExpiresAt.Equal(wantExpiry) {
		t.Fatalf("SSO session ExpiresAt=%s, want %s (strictest across multi-tenant memberships)", res.ExpiresAt, wantExpiry)
	}
}

func TestSessionTTLHoursDurationDefensiveCapNoOverflow(t *testing.T) {
	t.Parallel()
	if got := sessionTTLHoursDuration(0); got != 0 {
		t.Fatalf("sessionTTLHoursDuration(0) = %s, want 0", got)
	}
	if got := sessionTTLHoursDuration(-5); got != 0 {
		t.Fatalf("sessionTTLHoursDuration(-5) = %s, want 0", got)
	}
	if got := sessionTTLHoursDuration(1); got != time.Hour {
		t.Fatalf("sessionTTLHoursDuration(1) = %s, want 1h", got)
	}
	if got := sessionTTLHoursDuration(8760); got != 8760*time.Hour {
		t.Fatalf("sessionTTLHoursDuration(8760) = %s, want 8760h", got)
	}
	// Values far above 8760h (which would overflow int64 nanoseconds if multiplied
	// directly) must clamp defensively at 8760h.
	if got := sessionTTLHoursDuration(1_000_000_000); got != 8760*time.Hour {
		t.Fatalf("sessionTTLHoursDuration(1e9) = %s, want 8760h", got)
	}
}

func TestMemoryRepositoryUpsertSecurityPolicyClampsAndNotifiesAffectedSessions(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	now := time.Date(2026, 8, 1, 12, 0, 0, 0, time.UTC)

	pub, _, licEnv := newSignedTestLicense(t, now, license.EditionEnterprise, 25, 4, license.AllModules(), now.Add(30*24*time.Hour), 7)
	svc, repo, revoker := newTestService(t, &now, config.EnterpriseConfig{
		Mode:               true,
		LicensePublicKey:   formatKeyOverride("test-k1", pub),
		AuditRetentionDays: 365,
	})
	org, err := svc.EnsureOrganization(ctx, "tenant_clamp")
	if err != nil {
		t.Fatalf("EnsureOrganization: %v", err)
	}
	if _, err := svc.InstallLicense(ctx, "tenant_clamp", licEnv, AuditActor{AccountID: "acct_owner", Role: RoleOwner}); err != nil {
		t.Fatalf("InstallLicense: %v", err)
	}
	repo.SeedAccount("tenant_clamp", "acct_aged", "actor_aged", "aged@example.com", "Aged")
	repo.SeedAccount("tenant_clamp", "acct_fresh", "actor_fresh", "fresh@example.com", "Fresh")
	repo.SeedAccount("tenant_clamp", "acct_skew", "actor_skew", "skew@example.com", "Skew")
	_, _ = repo.UpsertMembership(ctx, Member{
		ID: "mem_aged", OrgID: org.ID, TenantID: "tenant_clamp", AccountID: "acct_aged",
		ActorID: "actor_aged", Role: RoleMember, Status: MemberStatusActive, SeatOccupied: true,
	})
	_, _ = repo.UpsertMembership(ctx, Member{
		ID: "mem_fresh", OrgID: org.ID, TenantID: "tenant_clamp", AccountID: "acct_fresh",
		ActorID: "actor_fresh", Role: RoleMember, Status: MemberStatusActive, SeatOccupied: true,
	})
	_, _ = repo.UpsertMembership(ctx, Member{
		ID: "mem_skew", OrgID: org.ID, TenantID: "tenant_clamp", AccountID: "acct_skew",
		ActorID: "actor_skew", Role: RoleMember, Status: MemberStatusActive, SeatOccupied: true,
	})

	agedHash := make([]byte, 32)
	agedHash[0] = 0xAA
	freshHash := make([]byte, 32)
	freshHash[0] = 0xBB
	skewHash := make([]byte, 32)
	skewHash[0] = 0xCC

	repo.SeedSession(MemorySessionRecord{
		ID: "sess_aged", AccountID: "acct_aged", HumanTenantID: "tenant_clamp",
		TokenHash: agedHash, CreatedAt: now.Add(-2 * time.Hour), ExpiresAt: now.Add(718 * time.Hour),
	})
	repo.SeedSession(MemorySessionRecord{
		ID: "sess_fresh", AccountID: "acct_fresh", HumanTenantID: "tenant_clamp",
		TokenHash: freshHash, CreatedAt: now.Add(-10 * time.Minute), ExpiresAt: now.Add(719 * time.Hour),
	})
	repo.SeedSession(MemorySessionRecord{
		ID: "sess_skew", AccountID: "acct_skew", HumanTenantID: "tenant_clamp",
		TokenHash: skewHash, CreatedAt: now.Add(5 * time.Minute), ExpiresAt: now.Add(720 * time.Hour),
	})

	_, err = svc.UpdateSecurityPolicy(ctx, "tenant_clamp", UpdateSecurityPolicyInput{
		MaxSessionTTLHours: 1,
		AuditRetentionDays: 365,
	}, AuditActor{AccountID: "acct_owner", Role: RoleOwner})
	if err != nil {
		t.Fatalf("UpdateSecurityPolicy: %v", err)
	}

	if _, ok := repo.GetActiveSession(agedHash); ok {
		t.Fatal("aged session must be inactive after clamping to 1h")
	}
	freshRec, ok := repo.GetActiveSession(freshHash)
	if !ok {
		t.Fatal("fresh session must remain active after clamping to 1h")
	}
	if want := now.Add(50 * time.Minute); !freshRec.ExpiresAt.Equal(want) {
		t.Fatalf("fresh ExpiresAt = %s, want %s", freshRec.ExpiresAt, want)
	}
	skewRec, ok := repo.GetActiveSession(skewHash)
	if !ok {
		t.Fatal("mild future-skew session must remain active and bounded by now+1h")
	}
	if want := now.Add(time.Hour); !skewRec.ExpiresAt.Equal(want) {
		t.Fatalf("skew ExpiresAt = %s, want %s", skewRec.ExpiresAt, want)
	}
	if len(revoker.digests) != 3 || len(revoker.accounts) != 1 || revoker.accounts[0] != "acct_aged" {
		t.Fatalf("unexpected revoker calls: digests=%d accounts=%v (want 3 digests, [acct_aged])", len(revoker.digests), revoker.accounts)
	}
}

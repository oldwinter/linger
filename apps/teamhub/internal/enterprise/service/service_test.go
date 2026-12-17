package service

import (
	"bytes"
	"context"
	"crypto"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/audit"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/inferencepool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/license"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/policy"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/sso"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

type recordingSessionRevoker struct {
	mu       sync.Mutex
	digests  []string
	accounts []string
}

func (r *recordingSessionRevoker) NotifySessionTokenRevoked(digest []byte) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.digests = append(r.digests, hex.EncodeToString(digest))
}

func (r *recordingSessionRevoker) NotifyAccountSessionsRevoked(accountID string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.accounts = append(r.accounts, accountID)
}

func newTestSecretBox(t *testing.T) *secretbox.Box {
	t.Helper()
	key := make([]byte, 32)
	for i := range key {
		key[i] = byte(i + 1)
	}
	box, err := secretbox.New(base64.StdEncoding.EncodeToString(key))
	if err != nil {
		t.Fatalf("secretbox.New: %v", err)
	}
	return box
}

func newSignedTestLicense(
	t *testing.T,
	now time.Time,
	edition license.Edition,
	seatCap int,
	maxNodes int,
	modules license.Modules,
	expiresAt time.Time,
	graceDays int,
) (ed25519.PublicKey, ed25519.PrivateKey, license.Envelope) {
	t.Helper()
	pub, priv, err := license.GenerateKeyPair()
	if err != nil {
		t.Fatalf("GenerateKeyPair: %v", err)
	}
	payload := license.Payload{
		Schema:            license.PayloadSchemaV1,
		LicenseID:         "lic-test-001",
		CustomerName:      "Acme Semiconductor",
		CustomerOrgID:     "acme-semi",
		Edition:           edition,
		SeatCap:           seatCap,
		MaxInferenceNodes: maxNodes,
		Modules:           modules,
		IssuedAt:          now.Add(-24 * time.Hour),
		NotBefore:         now.Add(-24 * time.Hour),
		ExpiresAt:         expiresAt,
		GracePeriodDays:   graceDays,
	}
	env, _, err := license.SignPayload("test-k1", priv, payload)
	if err != nil {
		t.Fatalf("license.SignPayload: %v", err)
	}
	return pub, priv, env
}

func formatKeyOverride(keyID string, pub ed25519.PublicKey) string {
	return keyID + "=" + license.EncodePublicKey(pub)
}

func newTestService(t *testing.T, now *time.Time, enterpriseCfg config.EnterpriseConfig, extraOpts ...func(*Options)) (*Service, *MemoryRepository, *recordingSessionRevoker) {
	t.Helper()
	repo := NewMemoryRepository()
	clock := func() time.Time { return now.UTC() }
	repo.SetClock(clock)
	revoker := &recordingSessionRevoker{}
	opts := Options{
		SecretBox: newTestSecretBox(t),
		Revoker:   revoker,
		Clock:     clock,
	}
	for _, fn := range extraOpts {
		fn(&opts)
	}
	svc := New(repo, Config{
		Enterprise:         enterpriseCfg,
		PublicWebURL:       "http://teamhub.local:8080",
		SessionTTL:         24 * time.Hour,
		SessionMaxLifetime: 7 * 24 * time.Hour,
	}, opts)
	t.Cleanup(svc.Close)
	return svc, repo, revoker
}

func TestLicensePrecedenceLifecycleAndRollbackWarning(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	now := time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC)

	pub, priv, fileEnv := newSignedTestLicense(t, now, license.EditionEnterprise, 25, 4,
		license.Modules{RBAC: true, PolicyLock: true, AuditExport: true},
		now.Add(10*24*time.Hour), 7)

	// Write a license file on disk for fallback precedence check.
	tmpDir := t.TempDir()
	licPath := filepath.Join(tmpDir, "teamhub.lingerx-license")
	rawFile, err := json.Marshal(fileEnv)
	if err != nil {
		t.Fatalf("marshal license file: %v", err)
	}
	if err := os.WriteFile(licPath, rawFile, 0o600); err != nil {
		t.Fatalf("write license file: %v", err)
	}

	// 1. Community fallback when neither DB nor file is configured.
	svcUnlic, _, _ := newTestService(t, &now, config.EnterpriseConfig{
		Mode:               true,
		LicensePublicKey:   formatKeyOverride("test-k1", pub),
		AuditRetentionDays: 365,
	})
	st, err := svcUnlic.GetLicenseStatus(ctx, "ten_unlic")
	if err != nil {
		t.Fatalf("GetLicenseStatus community: %v", err)
	}
	if st.Decision.State != license.StateUnlicensed || st.Decision.EffectiveSeatCap != license.DefaultCommunitySeatCap {
		t.Fatalf("expected unlicensed with %d community seats, got state=%s seats=%d",
			license.DefaultCommunitySeatCap, st.Decision.State, st.Decision.EffectiveSeatCap)
	}

	// 2. File license picked up when DB has none; DB license overrides file once installed.
	svc, _, _ := newTestService(t, &now, config.EnterpriseConfig{
		Mode:                   true,
		LicenseFile:            licPath,
		LicensePublicKey:       formatKeyOverride("test-k1", pub),
		ClockRollbackThreshold: 24 * time.Hour,
		AuditRetentionDays:     365,
	})
	st, err = svc.GetLicenseStatus(ctx, "ten_1")
	if err != nil {
		t.Fatalf("GetLicenseStatus from file: %v", err)
	}
	if st.Decision.State != license.StateActive || st.Decision.EffectiveSeatCap != 25 || st.Decision.LicenseID != "lic-test-001" {
		t.Fatalf("expected active 25-seat file license, got state=%s seats=%d id=%s",
			st.Decision.State, st.Decision.EffectiveSeatCap, st.Decision.LicenseID)
	}

	// Install a 100-seat DB license; DB precedence wins over file.
	dbEnv, _, err := license.SignPayload("test-k1", priv, license.Payload{
		Schema:            license.PayloadSchemaV1,
		LicenseID:         "lic-db-100",
		CustomerName:      "Acme DB",
		CustomerOrgID:     "acme-db",
		Edition:           license.EditionEnterprise,
		SeatCap:           100,
		MaxInferenceNodes: 8,
		Modules:           license.AllModules(),
		IssuedAt:          now.Add(-time.Hour),
		NotBefore:         now.Add(-time.Hour),
		ExpiresAt:         now.Add(3 * 24 * time.Hour),
		GracePeriodDays:   2,
	})
	if err != nil {
		t.Fatalf("license.SignPayload dbEnv: %v", err)
	}

	installed, err := svc.InstallLicense(ctx, "ten_1", dbEnv, AuditActor{AccountID: "acc_owner", Role: RoleOwner})
	if err != nil {
		t.Fatalf("InstallLicense: %v", err)
	}
	if installed.Decision.LicenseID != "lic-db-100" || installed.Decision.EffectiveSeatCap != 100 || installed.Decision.State != license.StateActive {
		t.Fatalf("expected active 100-seat DB license, got %+v", installed)
	}

	// 3. Advance clock into grace period (expires + 1d, within 2d grace).
	now = now.Add(4 * 24 * time.Hour)
	st, err = svc.GetLicenseStatus(ctx, "ten_1")
	if err != nil {
		t.Fatalf("GetLicenseStatus grace: %v", err)
	}
	if st.Decision.State != license.StateGrace {
		t.Fatalf("expected grace state, got %s", st.Decision.State)
	}

	// 4. Advance clock past grace into expired_readonly.
	now = now.Add(3 * 24 * time.Hour)
	st, err = svc.GetLicenseStatus(ctx, "ten_1")
	if err != nil {
		t.Fatalf("GetLicenseStatus expired: %v", err)
	}
	if st.Decision.State != license.StateExpiredReadOnly {
		t.Fatalf("expected expired_readonly state, got %s", st.Decision.State)
	}
	if _, err := svc.CheckAdminWrite(ctx, "ten_1"); !errors.Is(err, ErrLicenseExpiredReadOnly) {
		t.Fatalf("expected ErrLicenseExpiredReadOnly on admin write, got %v", err)
	}

	// 5. Roll clock backward by 48h (>24h threshold): high-water mark stays monotonic, state stays expired_readonly, and rollback audit warning is recorded.
	now = now.Add(-48 * time.Hour)
	st, err = svc.GetLicenseStatus(ctx, "ten_1")
	if err != nil {
		t.Fatalf("GetLicenseStatus after rollback: %v", err)
	}
	if st.Decision.State != license.StateExpiredReadOnly {
		t.Fatalf("clock rollback must not defeat expired_readonly; got %s", st.Decision.State)
	}
	events, err := svc.ListAuditEvents(ctx, "ten_1", AuditListFilter{Action: "license.clock_rollback_detected"})
	if err != nil {
		t.Fatalf("ListAuditEvents: %v", err)
	}
	if len(events.Events) == 0 {
		t.Fatalf("expected license.clock_rollback_detected audit event after >24h clock rollback")
	}

	// 6. Renew license offline even while expired_readonly.
	renewEnv, _, err := license.SignPayload("test-k1", priv, license.Payload{
		Schema:            license.PayloadSchemaV1,
		LicenseID:         "lic-db-renewed",
		CustomerName:      "Acme DB",
		CustomerOrgID:     "acme-db",
		Edition:           license.EditionEnterprise,
		SeatCap:           120,
		MaxInferenceNodes: 10,
		Modules:           license.AllModules(),
		IssuedAt:          now,
		NotBefore:         now,
		ExpiresAt:         now.Add(365 * 24 * time.Hour),
		GracePeriodDays:   14,
	})
	if err != nil {
		t.Fatalf("sign renewal: %v", err)
	}
	renewed, err := svc.InstallLicense(ctx, "ten_1", renewEnv, AuditActor{AccountID: "acc_owner", Role: RoleOwner})
	if err != nil {
		t.Fatalf("InstallLicense renewal: %v", err)
	}
	if renewed.Decision.State != license.StateActive || renewed.Decision.EffectiveSeatCap != 120 {
		t.Fatalf("expected renewed active 120-seat license, got %+v", renewed.Decision)
	}
}

func TestMembersSeatCapLastOwnerAndAtomicOffboarding(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	now := time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC)

	pub, _, env := newSignedTestLicense(t, now, license.EditionEnterprise, 2, 2, license.AllModules(), now.Add(30*24*time.Hour), 7)
	svc, repo, revoker := newTestService(t, &now, config.EnterpriseConfig{
		Mode:               true,
		LicensePublicKey:   formatKeyOverride("test-k1", pub),
		AuditRetentionDays: 365,
	})
	if _, err := svc.InstallLicense(ctx, "ten_m", env, AuditActor{AccountID: "acc_owner", Role: RoleOwner}); err != nil {
		t.Fatalf("InstallLicense: %v", err)
	}

	repo.SeedAccount("ten_m", "acc_owner", "act_owner", "owner@acme.local", "Owner")
	repo.SeedAccount("ten_m", "acc_bob", "act_bob", "bob@acme.local", "Bob")
	repo.SeedAccount("ten_m", "acc_carol", "act_carol", "carol@acme.local", "Carol")

	// Resolve owner first -> bootstraps as first owner occupying seat 1/2.
	ownerPM, err := svc.ResolvePrincipalMembership(ctx, "ten_m", "acc_owner")
	if err != nil {
		t.Fatalf("ResolvePrincipalMembership owner: %v", err)
	}
	if ownerPM.Role != RoleOwner || ownerPM.Status != MemberStatusActive {
		t.Fatalf("expected initial owner bootstrap, got %+v", ownerPM)
	}

	// Last-owner protection: cannot demote or offboard sole owner.
	memberRole := RoleMember
	if _, err := svc.UpdateMember(ctx, "ten_m", ownerPM.MemberID, UpdateMemberInput{Role: &memberRole}, AuditActor{AccountID: "acc_owner", Role: RoleOwner}); !errors.Is(err, ErrLastOwnerProtected) {
		t.Fatalf("expected ErrLastOwnerProtected on sole owner demote, got %v", err)
	}
	if _, err := svc.OffboardMember(ctx, "ten_m", ownerPM.MemberID, "quit", AuditActor{AccountID: "acc_owner", Role: RoleOwner}); !errors.Is(err, ErrLastOwnerProtected) {
		t.Fatalf("expected ErrLastOwnerProtected on sole owner offboard, got %v", err)
	}

	// Invite and onboard Bob (seat 2/2).
	invBob, err := svc.CreateInvitation(ctx, "ten_m", CreateInvitationInput{Email: "bob@acme.local", Role: RoleMember}, AuditActor{AccountID: "acc_owner", Role: RoleOwner})
	if err != nil {
		t.Fatalf("CreateInvitation bob: %v", err)
	}
	acceptedBob, err := svc.AcceptInvitation(ctx, AcceptInvitationInput{
		InviteToken: invBob.InviteToken,
		DisplayName: "Bob",
	}, AuditActor{AccountID: "acc_bob", Role: RoleMember})
	if err != nil {
		t.Fatalf("AcceptInvitation bob: %v", err)
	}

	// Seat cap is 2; inviting Carol must fail with ErrSeatCapExceeded.
	if _, err := svc.CreateInvitation(ctx, "ten_m", CreateInvitationInput{Email: "carol@acme.local", Role: RoleMember}, AuditActor{AccountID: "acc_owner", Role: RoleOwner}); !errors.Is(err, ErrSeatCapExceeded) {
		t.Fatalf("expected ErrSeatCapExceeded at 2/2 seats, got %v", err)
	}

	// Seed Bob's active session, paired phones, local computer credential generation, and lxpool_ token.
	bobAccountID := acceptedBob.Member.AccountID
	bobActorID := acceptedBob.Member.ActorID
	bobSessionHash := sha256Bytes("bob-session-secret")
	repo.SeedSession(MemorySessionRecord{
		ID:            "sess_bob",
		AccountID:     bobAccountID,
		Email:         "bob@acme.local",
		HumanActorID:  bobActorID,
		HumanTenantID: "ten_m",
		TokenHash:     bobSessionHash,
		CreatedAt:     now,
		ExpiresAt:     now.Add(12 * time.Hour),
	})
	repo.SeedPairedPhones(bobAccountID, 2)
	repo.SeedLocalComputer("ten_m", bobActorID, 1)
	tokBob, err := svc.CreateInferenceToken(ctx, "ten_m", CreateInferenceTokenInput{
		TargetAccountID: bobAccountID,
		Label:           "bob-cli",
	}, AuditActor{AccountID: bobAccountID, Role: RoleMember})
	if err != nil {
		t.Fatalf("CreateInferenceToken bob: %v", err)
	}
	if _, err := svc.AuthenticateInferenceToken(ctx, tokBob.RawToken); err != nil {
		t.Fatalf("expected bob inference token valid before offboard, got %v", err)
	}

	// Atomic offboarding of Bob.
	res, err := svc.OffboardMember(ctx, "ten_m", acceptedBob.Member.ID, "left company", AuditActor{AccountID: "acc_owner", Role: RoleOwner})
	if err != nil {
		t.Fatalf("OffboardMember bob: %v", err)
	}
	if res.Member.Status != MemberStatusOffboarded || res.Member.SeatOccupied {
		t.Fatalf("expected bob offboarded with seat released, got %+v", res.Member)
	}
	if res.RevokedSessionsCount != 1 || res.RevokedPairedPhonesCount != 2 || res.RevokedInferenceTokensCount != 1 || res.InvalidatedComputersCount != 1 {
		t.Fatalf("unexpected atomic revocation counts: %+v", res)
	}
	if _, ok := repo.GetActiveSession(bobSessionHash); ok {
		t.Fatalf("bob session should be revoked immediately")
	}
	if repo.PairedPhoneCount(bobAccountID) != 0 {
		t.Fatalf("bob paired phones should be 0, got %d", repo.PairedPhoneCount(bobAccountID))
	}
	if repo.LocalComputerGeneration("ten_m", bobActorID) != 2 {
		t.Fatalf("bob local computer generation should increment to 2, got %d", repo.LocalComputerGeneration("ten_m", bobActorID))
	}
	if len(revoker.digests) != 1 || revoker.digests[0] != hex.EncodeToString(bobSessionHash) {
		t.Fatalf("expected SSE session token revocation callback for bob, got %v", revoker.digests)
	}
	if len(revoker.accounts) != 1 || revoker.accounts[0] != bobAccountID {
		t.Fatalf("expected SSE account revocation callback for bob, got %v", revoker.accounts)
	}
	if _, err := svc.AuthenticateInferenceToken(ctx, tokBob.RawToken); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("expected bob lxpool_ token rejected with ErrUnauthorized after offboarding, got %v", err)
	}
	if _, err := svc.ResolvePrincipalMembership(ctx, "ten_m", bobAccountID); !errors.Is(err, ErrMemberOffboarded) {
		t.Fatalf("expected ResolvePrincipalMembership ErrMemberOffboarded for bob, got %v", err)
	}

	// Seat 2/2 is now free -> inviting Carol succeeds!
	if _, err := svc.CreateInvitation(ctx, "ten_m", CreateInvitationInput{Email: "carol@acme.local", Role: RoleMember}, AuditActor{AccountID: "acc_owner", Role: RoleOwner}); err != nil {
		t.Fatalf("expected carol invite to succeed after bob seat released, got %v", err)
	}

	// Verify member.offboarded audit event exists.
	aud, err := svc.ListAuditEvents(ctx, "ten_m", AuditListFilter{Action: "member.offboarded"})
	if err != nil || len(aud.Events) != 1 {
		t.Fatalf("expected 1 member.offboarded audit event, got %d err=%v", len(aud.Events), err)
	}
}

func TestOffboardRevokesPendingInvitesBlocksSelfRejoinAndSuspendSeversSSE(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	now := time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC)

	pub, _, env := newSignedTestLicense(t, now, license.EditionEnterprise, 10, 10, license.AllModules(), now.Add(30*24*time.Hour), 7)
	svc, repo, revoker := newTestService(t, &now, config.EnterpriseConfig{
		Mode:               true,
		LicensePublicKey:   formatKeyOverride("test-k1", pub),
		AuditRetentionDays: 365,
	})
	if _, err := svc.InstallLicense(ctx, "ten_sec", env, AuditActor{AccountID: "acc_owner", Role: RoleOwner}); err != nil {
		t.Fatalf("InstallLicense: %v", err)
	}
	repo.SeedAccount("ten_sec", "acc_owner", "act_owner", "owner@acme.local", "Owner")
	repo.SeedAccount("ten_sec", "acc_charlie", "act_charlie", "charlie@acme.local", "Charlie")
	repo.SeedAccount("ten_sec", "acc_dave", "act_dave", "dave@acme.local", "Dave")
	if _, err := svc.ResolvePrincipalMembership(ctx, "ten_sec", "acc_owner"); err != nil {
		t.Fatalf("owner bootstrap: %v", err)
	}

	// 1. Onboard Charlie and also create a pending invitation for Charlie's email before offboarding.
	inv1, err := svc.CreateInvitation(ctx, "ten_sec", CreateInvitationInput{Email: "charlie@acme.local", Role: RoleMember}, AuditActor{AccountID: "acc_owner", Role: RoleOwner})
	if err != nil {
		t.Fatalf("CreateInvitation charlie 1: %v", err)
	}
	charlieAcc, err := svc.AcceptInvitation(ctx, AcceptInvitationInput{
		InviteToken: inv1.InviteToken,
		DisplayName: "Charlie",
	}, AuditActor{AccountID: "acc_charlie", Role: RoleMember})
	if err != nil {
		t.Fatalf("AcceptInvitation charlie: %v", err)
	}
	invStale, err := svc.CreateInvitation(ctx, "ten_sec", CreateInvitationInput{Email: "charlie@acme.local", Role: RoleMember}, AuditActor{AccountID: "acc_owner", Role: RoleOwner})
	if err != nil {
		t.Fatalf("CreateInvitation charlie stale: %v", err)
	}

	// Offboard Charlie -> stale pending invitation must be revoked atomically.
	if _, err := svc.OffboardMember(ctx, "ten_sec", charlieAcc.Member.ID, "departed", AuditActor{AccountID: "acc_owner", Role: RoleOwner}); err != nil {
		t.Fatalf("OffboardMember charlie: %v", err)
	}
	if _, err := svc.AcceptInvitation(ctx, AcceptInvitationInput{
		InviteToken: invStale.InviteToken,
		DisplayName: "Charlie Rejoin",
	}, AuditActor{}); !errors.Is(err, ErrInvalidInviteToken) {
		t.Fatalf("expected ErrInvalidInviteToken for revoked stale invite after offboarding, got %v", err)
	}

	// Even if a fresh pending invite exists for an offboarded member, AcceptInvitation refuses to overwrite offboarded status.
	invAfterOffboard, err := svc.CreateInvitation(ctx, "ten_sec", CreateInvitationInput{Email: "charlie@acme.local", Role: RoleMember}, AuditActor{AccountID: "acc_owner", Role: RoleOwner})
	if err != nil {
		t.Fatalf("CreateInvitation charlie after offboard: %v", err)
	}
	if _, err := svc.AcceptInvitation(ctx, AcceptInvitationInput{
		InviteToken: invAfterOffboard.InviteToken,
		DisplayName: "Charlie Self Reinstate",
	}, AuditActor{}); !errors.Is(err, ErrMemberOffboarded) {
		t.Fatalf("expected ErrMemberOffboarded blocking self-reinstatement, got %v", err)
	}

	// 2. Onboard Dave, seed active session, then suspend Dave -> session revoked & SSE revoker notified!
	invDave, err := svc.CreateInvitation(ctx, "ten_sec", CreateInvitationInput{Email: "dave@acme.local", Role: RoleMember}, AuditActor{AccountID: "acc_owner", Role: RoleOwner})
	if err != nil {
		t.Fatalf("CreateInvitation dave: %v", err)
	}
	daveAcc, err := svc.AcceptInvitation(ctx, AcceptInvitationInput{
		InviteToken: invDave.InviteToken,
		DisplayName: "Dave",
	}, AuditActor{AccountID: "acc_dave", Role: RoleMember})
	if err != nil {
		t.Fatalf("AcceptInvitation dave: %v", err)
	}
	daveSessHash := sha256Bytes("dave-active-session")
	repo.SeedSession(MemorySessionRecord{
		ID:            "sess_dave",
		AccountID:     daveAcc.Member.AccountID,
		Email:         "dave@acme.local",
		HumanActorID:  daveAcc.Member.ActorID,
		HumanTenantID: "ten_sec",
		TokenHash:     daveSessHash,
		CreatedAt:     now,
		ExpiresAt:     now.Add(12 * time.Hour),
	})

	revoker.digests = nil
	revoker.accounts = nil
	suspendedStatus := MemberStatusSuspended
	updatedDave, err := svc.UpdateMember(ctx, "ten_sec", daveAcc.Member.ID, UpdateMemberInput{
		Status: &suspendedStatus,
	}, AuditActor{AccountID: "acc_owner", Role: RoleOwner})
	if err != nil {
		t.Fatalf("UpdateMember suspend dave: %v", err)
	}
	if updatedDave.Status != MemberStatusSuspended {
		t.Fatalf("dave status = %q, want suspended", updatedDave.Status)
	}
	if _, active := repo.GetActiveSession(daveSessHash); active {
		t.Fatalf("dave session must be revoked upon suspension")
	}
	if len(revoker.digests) != 1 || revoker.digests[0] != hex.EncodeToString(daveSessHash) {
		t.Fatalf("expected SSE session token revocation for suspended dave, got %v", revoker.digests)
	}
	if len(revoker.accounts) != 1 || revoker.accounts[0] != daveAcc.Member.AccountID {
		t.Fatalf("expected SSE account revocation for suspended dave, got %v", revoker.accounts)
	}
}

func TestOIDCSSOFullPKCEFlowBindingCookieAndReplayRejection(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Second)

	rsaKey, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("rsa.GenerateKey: %v", err)
	}
	const kid = "idp-rsa-1"
	const clientID = "linger-enterprise-client"
	const clientSecret = "super-secret-idp-client"

	var expectedNonce string
	var expectedChallenge string
	var idpURL string
	var mu sync.Mutex

	idp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/.well-known/openid-configuration":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"issuer":                 idpURL,
				"authorization_endpoint": idpURL + "/authorize",
				"token_endpoint":         idpURL + "/token",
				"jwks_uri":               idpURL + "/jwks",
			})
		case "/jwks":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"keys": []map[string]any{{
					"kty": "RSA",
					"kid": kid,
					"alg": "RS256",
					"use": "sig",
					"n":   base64.RawURLEncoding.EncodeToString(rsaKey.N.Bytes()),
					"e":   base64.RawURLEncoding.EncodeToString(big.NewInt(int64(rsaKey.E)).Bytes()),
				}},
			})
		case "/token":
			if err := r.ParseForm(); err != nil {
				http.Error(w, "bad form", http.StatusBadRequest)
				return
			}
			verifier := r.FormValue("code_verifier")
			sum := sha256.Sum256([]byte(verifier))
			gotChallenge := base64.RawURLEncoding.EncodeToString(sum[:])
			mu.Lock()
			wantChallenge := expectedChallenge
			nonce := expectedNonce
			mu.Unlock()
			if gotChallenge != wantChallenge {
				http.Error(w, "pkce mismatch", http.StatusBadRequest)
				return
			}
			claims := map[string]any{
				"iss":            idpURL,
				"sub":            "idp-user-alice",
				"aud":            clientID,
				"exp":            now.Add(15 * time.Minute).Unix(),
				"iat":            now.Unix(),
				"nonce":          nonce,
				"email":          "alice@acme.local",
				"email_verified": true,
				"name":           "Alice Engineer",
				"groups":         []string{"sec-ops"},
			}
			signed, signErr := signTestRS256JWT(rsaKey, kid, claims)
			if signErr != nil {
				http.Error(w, signErr.Error(), http.StatusInternalServerError)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"access_token": "idp-access-token",
				"token_type":   "Bearer",
				"expires_in":   900,
				"id_token":     signed,
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer idp.Close()
	idpURL = idp.URL

	pub, _, env := newSignedTestLicense(t, now, license.EditionEnterprise, 10, 2, license.AllModules(), now.Add(30*24*time.Hour), 7)
	svc, _, _ := newTestService(t, &now, config.EnterpriseConfig{
		Mode:               true,
		LicensePublicKey:   formatKeyOverride("test-k1", pub),
		AuditRetentionDays: 365,
	}, func(o *Options) {
		o.OIDCClientBuilder = func(cfg sso.ProviderConfig) (*sso.Client, error) {
			cfg.AllowPrivateLANIssuer = true
			cfg.RequireHTTPS = false
			return sso.NewClient(cfg, sso.WithClock(func() time.Time { return now }))
		}
	})
	if _, err := svc.InstallLicense(ctx, "ten_sso", env, AuditActor{AccountID: "acc_owner", Role: RoleOwner}); err != nil {
		t.Fatalf("InstallLicense: %v", err)
	}

	prov, err := svc.CreateSSOProvider(ctx, "ten_sso", CreateSSOProviderInput{
		Slug:                   "keycloak-corp",
		DisplayName:            "Corp Keycloak",
		Protocol:               "oidc",
		Enabled:                true,
		IssuerURL:              idpURL,
		AuthorizationEndpoint:  idpURL + "/authorize",
		TokenEndpoint:          idpURL + "/token",
		JWKSUri:                idpURL + "/jwks",
		ClientID:               clientID,
		ClientSecret:           clientSecret,
		AllowedEmailDomains:    []string{"acme.local"},
		DefaultRole:            RoleMember,
		RoleClaimName:          "groups",
		RoleMapping:            map[string]string{"sec-ops": RoleSecurityAdmin},
		JITProvisioningEnabled: true,
		EnforceSSOOnly:         true,
	}, AuditActor{AccountID: "acc_owner", Role: RoleOwner})
	if err != nil {
		t.Fatalf("CreateSSOProvider: %v", err)
	}
	if !prov.HasClientSecret {
		t.Fatalf("expected provider HasClientSecret=true")
	}

	// Start OIDC login flow.
	startRes, err := svc.StartOIDCLogin(ctx, StartOIDCLoginInput{
		ProviderSlugOrID: "keycloak-corp",
		RedirectURI:      "http://teamhub.local:8080/v0/auth/sso/keycloak-corp/callback",
		PostLoginPath:    "/enterprise",
		ClientIP:         "10.0.0.5",
	})
	if err != nil {
		t.Fatalf("StartOIDCLogin: %v", err)
	}
	parsedAuthURL, err := url.Parse(startRes.AuthorizationURL)
	if err != nil {
		t.Fatalf("parse authorization URL: %v", err)
	}
	q := parsedAuthURL.Query()
	mu.Lock()
	expectedNonce = q.Get("nonce")
	expectedChallenge = q.Get("code_challenge")
	mu.Unlock()
	if q.Get("code_challenge_method") != "S256" || expectedNonce == "" || expectedChallenge == "" {
		t.Fatalf("missing PKCE S256 or nonce in auth URL: %s", startRes.AuthorizationURL)
	}

	// 1. Wrong binding cookie must fail CSRF check (state is NOT consumed or consumed safely).
	startResBad, err := svc.StartOIDCLogin(ctx, StartOIDCLoginInput{
		ProviderSlugOrID: prov.ID,
		RedirectURI:      "http://teamhub.local:8080/v0/auth/sso/keycloak-corp/callback",
	})
	if err != nil {
		t.Fatalf("StartOIDCLogin 2: %v", err)
	}
	if _, err := svc.CompleteOIDCCallback(ctx, CompleteOIDCCallbackInput{
		ProviderSlugOrID:   prov.ID,
		State:              startResBad.State,
		Code:               "auth-code-bad",
		BindingCookieValue: "attacker-cookie",
	}); !errors.Is(err, ErrOIDCCookieMismatch) {
		t.Fatalf("expected ErrOIDCCookieMismatch, got %v", err)
	}

	// 2. Valid callback completes JIT provisioning with mapped security_admin role and issues session.
	sessionRes, err := svc.CompleteOIDCCallback(ctx, CompleteOIDCCallbackInput{
		ProviderSlugOrID:   "keycloak-corp",
		State:              startRes.State,
		Code:               "auth-code-ok",
		BindingCookieValue: startRes.BindingCookieValue,
		ClientIP:           "10.0.0.5",
		UserAgent:          "test-browser",
	})
	if err != nil {
		t.Fatalf("CompleteOIDCCallback: %v", err)
	}
	if sessionRes.Email != "alice@acme.local" || sessionRes.Member.Role != RoleSecurityAdmin || len(sessionRes.RawToken) == 0 {
		t.Fatalf("unexpected SSO session result: %+v", sessionRes)
	}

	// 3. Replaying the same state must fail with ErrOIDCStateInvalid.
	if _, err := svc.CompleteOIDCCallback(ctx, CompleteOIDCCallbackInput{
		ProviderSlugOrID:   "keycloak-corp",
		State:              startRes.State,
		Code:               "auth-code-ok",
		BindingCookieValue: startRes.BindingCookieValue,
	}); !errors.Is(err, ErrOIDCStateInvalid) {
		t.Fatalf("expected ErrOIDCStateInvalid on state replay, got %v", err)
	}
}

func TestOrgPolicyLockEnforcementAndAuditing(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	now := time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC)
	pub, _, env := newSignedTestLicense(t, now, license.EditionEnterprise, 20, 4, license.AllModules(), now.Add(30*24*time.Hour), 7)
	svc, _, _ := newTestService(t, &now, config.EnterpriseConfig{
		Mode:               true,
		StrictAirgap:       true,
		LicensePublicKey:   formatKeyOverride("test-k1", pub),
		AuditRetentionDays: 365,
	})
	if _, err := svc.InstallLicense(ctx, "ten_p", env, AuditActor{AccountID: "acc_owner", Role: RoleOwner}); err != nil {
		t.Fatalf("InstallLicense: %v", err)
	}

	saved, err := svc.UpdateSecurityPolicy(ctx, "ten_p", UpdateSecurityPolicyInput{
		AirgapZeroEgress:          true,
		BlockPublicCloudModels:    true,
		AllowedModelProviders:     []string{"local", "lan_pool"},
		AllowExternalMCP:          false,
		AllowedMCPServers:         []string{"internal-git"},
		AllowWebSearch:            false,
		AllowMobileRelay:          false,
		AllowSkillExternalInstall: false,
		RequireSSOLogin:           false,
		MaxSessionTTLHours:        12,
		AuditRetentionDays:        365,
		DLPRedactSecrets:          true,
		CustomRules: map[string]any{
			"privacy_airlock_locked":            true,
			"privacy_min_mode":                  "strict",
			"privacy_required_block_categories": []string{"SECRET", "INTERNAL_PROJECT"},
			"privacy_org_glossary": []map[string]any{
				{"term": "ProjectTitan", "category": "INTERNAL_PROJECT"},
			},
			"privacy_org_regex_rules": []map[string]any{
				{"id": "fab-id", "name": "Fab Lot", "pattern": `LOT-[0-9]{6}`, "category": "INTERNAL_PROJECT"},
			},
		},
		LockedFields: []string{"privacy_mode", "org_glossary", "block_public_cloud_models"},
	}, AuditActor{AccountID: "acc_owner", Role: RoleOwner})
	if err != nil {
		t.Fatalf("UpdateSecurityPolicy: %v", err)
	}
	if saved.PolicyVersion != 1 {
		t.Fatalf("expected policy_version=1, got %d", saved.PolicyVersion)
	}

	memberActor := AuditActor{AccountID: "acc_member", Role: RoleMember}

	// 1. Member attempting to disable Airlock or downgrade mode -> POLICY_LOCKED.
	err = svc.EnforceMemberPrivacyUpdate(ctx, "ten_p", policy.PersonalSecurityPolicy{
		PrivacyMode: policy.PrivacyModeOff,
	}, memberActor)
	if !errors.Is(err, policy.ErrPolicyLocked) {
		t.Fatalf("expected POLICY_LOCKED when disabling Airlock, got %v", err)
	}

	// 2. Member attempting to drop an org glossary term (empty glossary omits ProjectTitan) -> POLICY_LOCKED.
	err = svc.EnforceMemberPrivacyUpdate(ctx, "ten_p", policy.PersonalSecurityPolicy{
		PrivacyMode:            policy.PrivacyModeStrict,
		PrivacyBlockCategories: []string{"SECRET", "INTERNAL_PROJECT"},
		PrivacyGlossary:        []policy.GlossaryEntry{},
	}, memberActor)
	if !errors.Is(err, policy.ErrPolicyLocked) {
		t.Fatalf("expected POLICY_LOCKED when omitting org glossary term, got %v", err)
	}

	// 3. Member adding unauthorized MCP server -> POLICY_LOCKED, whitelisted allowed.
	if err := svc.EnforceMCPPolicy(ctx, "ten_p", "random-internet-mcp", memberActor); !errors.Is(err, policy.ErrPolicyLocked) {
		t.Fatalf("expected POLICY_LOCKED for unauthorized MCP, got %v", err)
	}
	if err := svc.EnforceMCPPolicy(ctx, "ten_p", "internal-git", memberActor); err != nil {
		t.Fatalf("expected whitelisted MCP allowed, got %v", err)
	}

	// 4. Member connecting public cloud BYOK -> POLICY_LOCKED, private LAN allowed.
	if err := svc.EnforceModelSourcePolicy(ctx, "ten_p", policy.ModelSourceKindCloud, "https://api.openai.com/v1", memberActor); !errors.Is(err, policy.ErrPolicyLocked) {
		t.Fatalf("expected POLICY_LOCKED for public cloud BYOK, got %v", err)
	}
	if err := svc.EnforceModelSourcePolicy(ctx, "ten_p", policy.ModelSourceKindInferencePool, "http://192.168.10.20:8000/v1", memberActor); err != nil {
		t.Fatalf("expected private LAN pool allowed, got %v", err)
	}

	// 5. Blocked external capability (web_search) -> POLICY_LOCKED.
	if err := svc.EnforceExternalCapability(ctx, "ten_p", policy.CapabilityWebSearch, memberActor); !errors.Is(err, policy.ErrPolicyLocked) {
		t.Fatalf("expected POLICY_LOCKED for web_search, got %v", err)
	}

	// Effective policy merges org glossary and org regex rules.
	eff, locked, err := svc.EffectivePolicy(ctx, "ten_p", policy.PersonalSecurityPolicy{
		PrivacyMode:     policy.PrivacyModePermissive,
		PrivacyGlossary: []policy.GlossaryEntry{{Term: "MyPersonalAlias", Category: "CUSTOM"}},
	})
	if err != nil || !locked {
		t.Fatalf("EffectivePolicy failed: locked=%v err=%v", locked, err)
	}
	if eff.PrivacyMode != policy.PrivacyModeStrict || len(eff.PrivacyGlossary) < 2 || len(eff.PrivacyRegexRules) != 1 {
		t.Fatalf("unexpected merged effective policy: %+v", eff)
	}

	// All 5 blocked attempts must have appended policy.violation_blocked audit events.
	aud, err := svc.ListAuditEvents(ctx, "ten_p", AuditListFilter{Action: "policy.violation_blocked"})
	if err != nil || len(aud.Events) < 5 {
		t.Fatalf("expected >=5 policy.violation_blocked audit events, got %d err=%v", len(aud.Events), err)
	}
}

func TestAuditHashChainNetworkSinkAndComplianceThreeSourceConvergence(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	now := time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC)
	pub, _, env := newSignedTestLicense(t, now, license.EditionEnterprise, 20, 4, license.AllModules(), now.Add(30*24*time.Hour), 7)
	svc, repo, _ := newTestService(t, &now, config.EnterpriseConfig{
		Mode:               true,
		StrictAirgap:       true,
		LicensePublicKey:   formatKeyOverride("test-k1", pub),
		AuditRetentionDays: 365,
	})
	if _, err := svc.InstallLicense(ctx, "ten_aud", env, AuditActor{AccountID: "acc_owner", Role: RoleOwner}); err != nil {
		t.Fatalf("InstallLicense: %v", err)
	}

	// Register networkactivity observer sink and verify blocked + LAN events enter the chain.
	var ledger networkactivity.Ledger
	unreg := ledger.RegisterSink(svc.HandleNetworkActivity)
	defer unreg()

	// Exercise the real ServerTransport blocked hook -> Ledger -> RegisterSink -> HandleNetworkActivity.
	deniedTransport := networkactivity.ServerTransport(http.DefaultTransport, "search", "web_search")
	blockedCtx := ledger.WithScope(ctx, networkactivity.Scope{Owner: "acc_owner"}, func(_ context.Context, _ networkactivity.Event) bool {
		return false
	})
	blockedReq, err := http.NewRequestWithContext(blockedCtx, http.MethodGet, "https://api.openai.com/v1/models", nil)
	if err != nil {
		t.Fatalf("new blocked req: %v", err)
	}
	if _, err := deniedTransport.RoundTrip(blockedReq); !errors.Is(err, networkactivity.ErrDenied) {
		t.Fatalf("expected ErrDenied from ServerTransport, got %v", err)
	}
	// Also test LAN observation via HandleNetworkActivity directly.
	svc.HandleNetworkActivity(networkactivity.ObservedEvent{
		Owner: "acc_owner",
		Event: networkactivity.Event{
			ID:       "obs-lan-1",
			At:       now.UnixMilli(),
			Source:   "teamhub",
			Kind:     "inference_pool",
			Target:   "192.168.10.20",
			Boundary: "lan",
			Sent:     512,
			Received: 2048,
			State:    "ok",
		},
	})

	// Daemon ingest: zero-plaintext accepted, raw prompt rejected.
	if _, err := svc.IngestDaemonAuditEvents(ctx, "ten_aud", AuditActor{AccountID: "acc_alice", Role: RoleMember}, []DaemonAuditIngestEvent{
		{
			EventType:              audit.EventTypeAirlockDecision,
			OccurredAt:             now,
			Action:                 "airlock.blocked",
			Outcome:                "blocked",
			DomainClass:            audit.DomainClassLoopback,
			AirgapLocked:           true,
			RedactedTotal:          2,
			RedactedCategoryCounts: map[string]int{"SECRET": 2},
			ModelSource:            "local",
			LocalTokens:            1200,
		},
	}); err != nil {
		t.Fatalf("IngestDaemonAuditEvents valid: %v", err)
	}
	if _, err := svc.IngestDaemonAuditEvents(ctx, "ten_aud", AuditActor{AccountID: "acc_alice", Role: RoleMember}, []DaemonAuditIngestEvent{
		{
			EventType:   audit.EventTypeAirlockDecision,
			OccurredAt:  now,
			Action:      "airlock.blocked",
			Outcome:     "blocked",
			DomainClass: audit.DomainClassLoopback,
			Attributes:  map[string]string{"prompt": "secret user prompt text"},
		},
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput when Daemon ingest includes raw prompt, got %v", err)
	}

	// Concurrent audit appends must preserve strict hash-chain integrity.
	var wg sync.WaitGroup
	for i := range 8 {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			_, _ = svc.RecordEvent(ctx, AppendAuditInput{
				TenantID: "ten_aud",
				Category: "auth",
				Action:   "auth.concurrent_check",
				Outcome:  "success",
				Severity: "info",
				Actor:    AuditActor{AccountID: fmt.Sprintf("acc_%d", idx), Role: RoleMember},
			})
		}(i)
	}
	wg.Wait()

	// Offline verifiable AuditExportReport must verify cleanly.
	rawReport, err := svc.ExportAuditReport(ctx, "ten_aud", 0, 0, 1000, AuditActor{AccountID: "acc_auditor", Role: RoleAuditor})
	if err != nil {
		t.Fatalf("ExportAuditReport: %v", err)
	}
	verifyRes, err := VerifyExportedReportOffline(rawReport, rawReport.OrgID)
	if err != nil || !verifyRes.Valid {
		t.Fatalf("offline verification failed: valid=%v err=%v", verifyRes.Valid, err)
	}

	// Three-source compliance report with 0 cloud tokens and 0 internet egress -> ZERO_EXFILTRATION_VERIFIED.
	repo.SetAgentUsage("ten_aud", AgentUsageTotals{
		LocalTokens: 5000,
		CloudTokens: 0,
	})
	compJSON, err := svc.ExportComplianceReport(ctx, "ten_aud", ComplianceExportInput{Format: ComplianceFormatJSON}, AuditActor{AccountID: "acc_auditor", Role: RoleAuditor})
	if err != nil {
		t.Fatalf("ExportComplianceReport JSON: %v", err)
	}
	if compJSON.Report.Summary.Verdict != audit.VerdictZeroExfiltrationVerified {
		t.Fatalf("expected ZERO_EXFILTRATION_VERIFIED, got %s (reasons=%v)", compJSON.Report.Summary.Verdict, compJSON.Report.Summary.VerdictReasons)
	}
	if compJSON.Report.Summary.LocalTokens < 5000 || compJSON.Report.Summary.BlockedEgressCount < 1 {
		t.Fatalf("expected converged local tokens and blocked egress, got %+v", compJSON.Report.Summary)
	}

	// CSV and self-contained HTML exports succeed and self-record audit_export.generated.
	compCSV, err := svc.ExportComplianceReport(ctx, "ten_aud", ComplianceExportInput{Format: ComplianceFormatCSV}, AuditActor{AccountID: "acc_auditor", Role: RoleAuditor})
	if err != nil || !strings.Contains(string(compCSV.Body), "seq,") {
		t.Fatalf("ExportComplianceReport CSV failed: err=%v", err)
	}
	compHTML, err := svc.ExportComplianceReport(ctx, "ten_aud", ComplianceExportInput{Format: ComplianceFormatHTML}, AuditActor{AccountID: "acc_auditor", Role: RoleAuditor})
	if err != nil || !strings.Contains(string(compHTML.Body), "ZERO_EXFILTRATION_VERIFIED") {
		t.Fatalf("ExportComplianceReport HTML failed: err=%v", err)
	}

	// Now inject cloud tokens into agent_usage_buckets -> verdict MUST NOT remain ZERO_EXFILTRATION_VERIFIED!
	repo.SetAgentUsage("ten_aud", AgentUsageTotals{
		LocalTokens: 5000,
		CloudTokens: 42,
	})
	compCloud, err := svc.ExportComplianceReport(ctx, "ten_aud", ComplianceExportInput{Format: ComplianceFormatJSON}, AuditActor{AccountID: "acc_auditor", Role: RoleAuditor})
	if err != nil {
		t.Fatalf("ExportComplianceReport with cloud tokens: %v", err)
	}
	if compCloud.Report.Summary.Verdict == audit.VerdictZeroExfiltrationVerified {
		t.Fatalf("verdict must downgrade when agent_usage_buckets reports cloud_tokens > 0")
	}

	// Verify self-audit events for audit_export.generated exist.
	exports, err := svc.ListAuditEvents(ctx, "ten_aud", AuditListFilter{Action: "audit_export.generated"})
	if err != nil || len(exports.Events) < 4 {
		t.Fatalf("expected >=4 audit_export.generated self-audit events, got %d err=%v", len(exports.Events), err)
	}
}

func TestSharedInferencePoolFourStepPipelineQuotaConcurrencyAndOffboard(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	now := time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC)

	blockGate := make(chan struct{})
	inFlightStarted := make(chan struct{}, 4)

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/models":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"object": "list",
				"data":   []map[string]any{{"id": "qwen2.5-72b", "object": "model", "owned_by": "vllm"}},
			})
		case "/v1/chat/completions":
			var req map[string]any
			_ = json.NewDecoder(r.Body).Decode(&req)
			if req["user"] == "hold" {
				inFlightStarted <- struct{}{}
				<-blockGate
			}
			if stream, _ := req["stream"].(bool); stream {
				w.Header().Set("Content-Type", "text/event-stream")
				w.WriteHeader(http.StatusOK)
				_, _ = fmt.Fprint(w, "data: {\"id\":\"chatcmpl-1\",\"choices\":[{\"delta\":{\"content\":\"hi\"}}]}\n\n")
				_, _ = fmt.Fprint(w, "data: {\"id\":\"chatcmpl-1\",\"choices\":[],\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":5,\"total_tokens\":15}}\n\n")
				_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"id":     "chatcmpl-1",
				"object": "chat.completion",
				"model":  "qwen2.5-72b",
				"choices": []map[string]any{{
					"index":   0,
					"message": map[string]any{"role": "assistant", "content": "hello from LAN"},
				}},
				"usage": map[string]any{"prompt_tokens": 12, "completion_tokens": 8, "total_tokens": 20},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer upstream.Close()

	pub, _, env := newSignedTestLicense(t, now, license.EditionEnterprise, 10, 1, license.AllModules(), now.Add(30*24*time.Hour), 7)
	svc, repo, _ := newTestService(t, &now, config.EnterpriseConfig{
		Mode:               true,
		LicensePublicKey:   formatKeyOverride("test-k1", pub),
		AuditRetentionDays: 365,
	}, func(o *Options) {
		o.CustomizePool = func(cfg *inferencepool.Config) {
			cfg.QueueTimeout = 150 * time.Millisecond
			cfg.MaxQueueSize = 1
		}
	})
	if _, err := svc.InstallLicense(ctx, "ten_inf", env, AuditActor{AccountID: "acc_owner", Role: RoleOwner}); err != nil {
		t.Fatalf("InstallLicense: %v", err)
	}
	repo.SeedAccount("ten_inf", "acc_owner", "act_owner", "owner@acme.local", "Owner")
	repo.SeedAccount("ten_inf", "acc_dev", "act_dev", "dev@acme.local", "Dev")
	_, _ = svc.ResolvePrincipalMembership(ctx, "ten_inf", "acc_owner")
	inv, err := svc.CreateInvitation(ctx, "ten_inf", CreateInvitationInput{Email: "dev@acme.local", Role: RoleMember}, AuditActor{AccountID: "acc_owner", Role: RoleOwner})
	if err != nil {
		t.Fatalf("CreateInvitation dev: %v", err)
	}
	devAcc, err := svc.AcceptInvitation(ctx, AcceptInvitationInput{
		InviteToken: inv.InviteToken,
		DisplayName: "Dev",
	}, AuditActor{AccountID: "acc_dev", Role: RoleMember})
	if err != nil {
		t.Fatalf("AcceptInvitation dev: %v", err)
	}
	devAccountID := devAcc.Member.AccountID

	// SSRF protection: cloud IMDS endpoint must be rejected.
	if _, err := svc.CreateInferenceNode(ctx, "ten_inf", CreateInferenceNodeInput{
		Name:         "bad-imds",
		EndpointURL:  "http://169.254.169.254/latest/meta-data",
		ProviderKind: "vllm",
	}, AuditActor{AccountID: "acc_owner", Role: RoleOwner}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected SSRF IMDS rejection, got %v", err)
	}

	// Register valid node (1/1 licensed cap).
	node, err := svc.CreateInferenceNode(ctx, "ten_inf", CreateInferenceNodeInput{
		Name:           "vllm-rack-1",
		EndpointURL:    upstream.URL,
		ProviderKind:   "vllm",
		APIKey:         "node-secret-key",
		Models:         []string{"qwen2.5-72b"},
		MaxConcurrency: 1,
	}, AuditActor{AccountID: "acc_owner", Role: RoleOwner})
	if err != nil {
		t.Fatalf("CreateInferenceNode: %v", err)
	}
	if !node.HasAPIKey {
		t.Fatalf("expected node.HasAPIKey=true")
	}

	// Second node exceeds MaxInferenceNodes=1 cap.
	if _, err := svc.CreateInferenceNode(ctx, "ten_inf", CreateInferenceNodeInput{
		Name:         "vllm-rack-2",
		EndpointURL:  upstream.URL,
		ProviderKind: "vllm",
	}, AuditActor{AccountID: "acc_owner", Role: RoleOwner}); !errors.Is(err, ErrInferenceNodeCapExceeded) {
		t.Fatalf("expected ErrInferenceNodeCapExceeded, got %v", err)
	}

	// Configure member quota: max 2 requests/day, max 1 concurrent request.
	if _, err := svc.UpsertInferenceQuota(ctx, "ten_inf", UpsertInferenceQuotaInput{
		ScopeType:             "role",
		ScopeID:               RoleMember,
		DailyRequestLimit:     2,
		DailyTokenLimit:       10000,
		MonthlyTokenLimit:     100000,
		MaxConcurrentRequests: 1,
		AllowedModels:         []string{"qwen2.5-72b"},
		Enabled:               true,
	}, AuditActor{AccountID: "acc_owner", Role: RoleOwner}); err != nil {
		t.Fatalf("UpsertInferenceQuota: %v", err)
	}

	tok, err := svc.CreateInferenceToken(ctx, "ten_inf", CreateInferenceTokenInput{
		TargetAccountID: devAccountID,
		Label:           "dev-laptop",
	}, AuditActor{AccountID: devAccountID, Role: RoleMember})
	if err != nil {
		t.Fatalf("CreateInferenceToken: %v", err)
	}

	authCtx, err := svc.AuthenticateInferenceToken(ctx, tok.RawToken)
	if err != nil {
		t.Fatalf("AuthenticateInferenceToken: %v", err)
	}

	// List models filtered by quota/token.
	models, err := svc.ListPoolModelsForAuth(ctx, authCtx)
	if err != nil || len(models) != 1 || models[0].ID != "qwen2.5-72b" {
		t.Fatalf("unexpected models list: %+v err=%v", models, err)
	}

	// Request 1 (SSE streaming): succeeds and records daily usage + audit metering.
	rec1 := httptest.NewRecorder()
	if err := svc.ProxyChatCompletions(ctx, authCtx, []byte(`{"model":"qwen2.5-72b","stream":true,"messages":[{"role":"user","content":"hi"}]}`), rec1); err != nil {
		t.Fatalf("ProxyChatCompletions stream: %v", err)
	}
	if rec1.Code != http.StatusOK || !bytes.Contains(rec1.Body.Bytes(), []byte("[DONE]")) {
		t.Fatalf("expected SSE [DONE] response, got code=%d body=%s", rec1.Code, rec1.Body.String())
	}

	// Request 2 (held open) + concurrent Request 3 -> Request 3 hits POOL_BUSY / concurrency 429!
	doneHold := make(chan error, 1)
	go func() {
		recHold := httptest.NewRecorder()
		doneHold <- svc.ProxyChatCompletions(ctx, authCtx, []byte(`{"model":"qwen2.5-72b","user":"hold","messages":[{"role":"user","content":"hold"}]}`), recHold)
	}()
	<-inFlightStarted

	recBusy := httptest.NewRecorder()
	busyErr := svc.ProxyChatCompletions(ctx, authCtx, []byte(`{"model":"qwen2.5-72b","messages":[{"role":"user","content":"concurrent"}]}`), recBusy)
	var pe *inferencepool.PoolError
	if !errors.As(busyErr, &pe) || pe.HTTPStatus != http.StatusTooManyRequests {
		t.Fatalf("expected 429 PoolError on concurrent saturation, got %v", busyErr)
	}
	close(blockGate)
	if err := <-doneHold; err != nil {
		t.Fatalf("held request failed: %v", err)
	}

	// Request 3 after 2 completed requests -> hits DailyRequestLimit=2 -> 429 QUOTA_EXCEEDED!
	recQuota := httptest.NewRecorder()
	quotaErr := svc.ProxyChatCompletions(ctx, authCtx, []byte(`{"model":"qwen2.5-72b","messages":[{"role":"user","content":"third"}]}`), recQuota)
	if !errors.As(quotaErr, &pe) || pe.Code != inferencepool.ErrCodeQuotaExceeded || pe.HTTPStatus != http.StatusTooManyRequests {
		t.Fatalf("expected 429 QUOTA_EXCEEDED after 2 daily requests, got %v", quotaErr)
	}

	// Verify daily usage persisted (2 requests, 35 tokens total).
	usage, err := svc.ListInferenceUsage(ctx, "ten_inf", now.Add(-24*time.Hour), now.Add(24*time.Hour), devAccountID, "", "", 50)
	if err != nil || len(usage) != 1 || usage[0].RequestCount != 2 || usage[0].TotalTokens != 35 {
		t.Fatalf("unexpected persisted daily inference usage: %+v err=%v", usage, err)
	}

	// Offboard dev -> token immediately rejected.
	if _, err := svc.OffboardMember(ctx, "ten_inf", devAcc.Member.ID, "offboard", AuditActor{AccountID: "acc_owner", Role: RoleOwner}); err != nil {
		t.Fatalf("OffboardMember dev: %v", err)
	}
	if _, err := svc.AuthenticateInferenceToken(ctx, tok.RawToken); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("expected lxpool_ token rejected immediately after offboarding, got %v", err)
	}
}

func signTestRS256JWT(priv *rsa.PrivateKey, kid string, claims map[string]any) (string, error) {
	headerJSON, err := json.Marshal(map[string]any{
		"alg": "RS256",
		"typ": "JWT",
		"kid": kid,
	})
	if err != nil {
		return "", err
	}
	payloadJSON, err := json.Marshal(claims)
	if err != nil {
		return "", err
	}
	signingInput := base64.RawURLEncoding.EncodeToString(headerJSON) + "." + base64.RawURLEncoding.EncodeToString(payloadJSON)
	digest := sha256.Sum256([]byte(signingInput))
	sig, err := rsa.SignPKCS1v15(rand.Reader, priv, crypto.SHA256, digest[:])
	if err != nil {
		return "", err
	}
	return signingInput + "." + base64.RawURLEncoding.EncodeToString(sig), nil
}

func TestOIDCBlocksUnverifiedEmailTakeoverRebindingAndArbitraryRedirectURI(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	now := time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC)

	rsaKey, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	const kid = "idp-sec-k1"
	const clientID = "linger-enterprise-sec"

	var (
		mu                sync.Mutex
		expectedChallenge string
		expectedNonce     string
		tokenSubject      string
		tokenEmail        string
		tokenVerified     bool
		idpURL            string
	)
	idp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/jwks":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"keys": []map[string]any{{
					"kty": "RSA",
					"use": "sig",
					"alg": "RS256",
					"kid": kid,
					"n":   base64.RawURLEncoding.EncodeToString(rsaKey.N.Bytes()),
					"e":   base64.RawURLEncoding.EncodeToString(big.NewInt(int64(rsaKey.E)).Bytes()),
				}},
			})
		case "/token":
			if err := r.ParseForm(); err != nil {
				http.Error(w, "bad form", http.StatusBadRequest)
				return
			}
			verifier := r.FormValue("code_verifier")
			sum := sha256.Sum256([]byte(verifier))
			gotChallenge := base64.RawURLEncoding.EncodeToString(sum[:])
			mu.Lock()
			wantChallenge := expectedChallenge
			nonce := expectedNonce
			sub := tokenSubject
			email := tokenEmail
			verified := tokenVerified
			mu.Unlock()
			if gotChallenge != wantChallenge {
				http.Error(w, "pkce mismatch", http.StatusBadRequest)
				return
			}
			claims := map[string]any{
				"iss":            idpURL,
				"sub":            sub,
				"aud":            clientID,
				"exp":            now.Add(15 * time.Minute).Unix(),
				"iat":            now.Unix(),
				"nonce":          nonce,
				"email":          email,
				"email_verified": verified,
				"name":           "Attacker",
			}
			signed, signErr := signTestRS256JWT(rsaKey, kid, claims)
			if signErr != nil {
				http.Error(w, signErr.Error(), http.StatusInternalServerError)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"access_token": "tok",
				"token_type":   "Bearer",
				"expires_in":   900,
				"id_token":     signed,
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer idp.Close()
	idpURL = idp.URL

	pub, _, env := newSignedTestLicense(t, now, license.EditionEnterprise, 10, 2, license.AllModules(), now.Add(30*24*time.Hour), 7)
	svc, repo, _ := newTestService(t, &now, config.EnterpriseConfig{
		Mode:               true,
		LicensePublicKey:   formatKeyOverride("test-k1", pub),
		AuditRetentionDays: 365,
	}, func(o *Options) {
		o.OIDCClientBuilder = func(cfg sso.ProviderConfig) (*sso.Client, error) {
			cfg.AllowPrivateLANIssuer = true
			cfg.RequireHTTPS = false
			return sso.NewClient(cfg, sso.WithClock(func() time.Time { return now }))
		}
	})
	if _, err := svc.InstallLicense(ctx, "ten_sec", env, AuditActor{AccountID: "acc_owner", Role: RoleOwner}); err != nil {
		t.Fatalf("InstallLicense: %v", err)
	}

	org, err := svc.EnsureOrganization(ctx, "ten_sec")
	if err != nil {
		t.Fatalf("EnsureOrganization: %v", err)
	}
	prov, err := svc.CreateSSOProvider(ctx, "ten_sec", CreateSSOProviderInput{
		Slug:                   "corp-oidc",
		DisplayName:            "Corp OIDC",
		Protocol:               "oidc",
		Enabled:                true,
		IssuerURL:              idpURL,
		AuthorizationEndpoint:  idpURL + "/authorize",
		TokenEndpoint:          idpURL + "/token",
		JWKSUri:                idpURL + "/jwks",
		ClientID:               clientID,
		AllowedEmailDomains:    []string{"acme.local"},
		DefaultRole:            RoleMember,
		JITProvisioningEnabled: true,
	}, AuditActor{AccountID: "acc_owner", Role: RoleOwner})
	if err != nil {
		t.Fatalf("CreateSSOProvider: %v", err)
	}

	// Seed existing owner already bound to legit-owner-sub-001, an unbound local admin, and an unbound pre-existing local account.
	repo.SeedAccount("ten_sec", "acc_owner", "act_owner", "owner@acme.local", "Owner")
	if _, err := repo.UpsertMembership(ctx, Member{
		ID:            "mem_owner",
		OrgID:         org.ID,
		TenantID:      "ten_sec",
		AccountID:     "acc_owner",
		ActorID:       "act_owner",
		Email:         "owner@acme.local",
		Role:          RoleOwner,
		Status:        MemberStatusActive,
		SeatOccupied:  true,
		SSOProviderID: prov.ID,
		SSOSubject:    "legit-owner-sub-001",
	}); err != nil {
		t.Fatalf("seed owner membership: %v", err)
	}
	repo.SeedAccount("ten_sec", "acc_admin", "act_admin", "admin@acme.local", "Admin")
	if _, err := repo.UpsertMembership(ctx, Member{
		ID:           "mem_admin",
		OrgID:        org.ID,
		TenantID:     "ten_sec",
		AccountID:    "acc_admin",
		ActorID:      "act_admin",
		Email:        "admin@acme.local",
		Role:         RoleAdmin,
		Status:       MemberStatusActive,
		SeatOccupied: true,
	}); err != nil {
		t.Fatalf("seed admin membership: %v", err)
	}
	repo.SeedAccount("ten_sec", "acc_local_only", "act_local_only", "preexisting@acme.local", "Preexisting")

	// 1. Arbitrary or tampered redirect_uri values MUST be rejected by StartOIDCLogin.
	for _, badRedirect := range []string{
		"https://untrusted.example/collect-code",
		"http://teamhub.local:8080/arbitrary/path",
		"http://teamhub.local:8080/v0/enterprise/sso/other-slug/callback",
		"http://teamhub.local:8080/v0/enterprise/sso/corp-oidc/callback?next=https://evil.example",
		"http://teamhub.local:8080/v0/enterprise/sso/corp-oidc/callback#frag",
		"https://teamhub.local:8080/v0/enterprise/sso/corp-oidc/callback",
		"http://user:pass@teamhub.local:8080/v0/enterprise/sso/corp-oidc/callback",
	} {
		if _, err := svc.StartOIDCLogin(ctx, StartOIDCLoginInput{
			ProviderSlugOrID: "corp-oidc",
			RedirectURI:      badRedirect,
		}); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("StartOIDCLogin(%q) err=%v, want ErrInvalidInput", badRedirect, err)
		}
	}

	runAttempt := func(sub, email string, verified bool) error {
		startRes, err := svc.StartOIDCLogin(ctx, StartOIDCLoginInput{
			ProviderSlugOrID: "corp-oidc",
		})
		if err != nil {
			t.Fatalf("StartOIDCLogin default redirect_uri: %v", err)
		}
		parsedAuth, err := url.Parse(startRes.AuthorizationURL)
		if err != nil {
			t.Fatalf("parse auth url: %v", err)
		}
		q := parsedAuth.Query()
		if got := q.Get("redirect_uri"); got != "http://teamhub.local:8080/v0/enterprise/sso/corp-oidc/callback" {
			t.Fatalf("unexpected default redirect_uri: %q", got)
		}
		mu.Lock()
		expectedNonce = q.Get("nonce")
		expectedChallenge = q.Get("code_challenge")
		tokenSubject = sub
		tokenEmail = email
		tokenVerified = verified
		mu.Unlock()
		_, cbErr := svc.CompleteOIDCCallback(ctx, CompleteOIDCCallbackInput{
			ProviderSlugOrID:   "corp-oidc",
			State:              startRes.State,
			Code:               "code-" + sub,
			BindingCookieValue: startRes.BindingCookieValue,
		})
		return cbErr
	}

	// 2. email_verified=false against owner account MUST fail with ErrEmailNotVerified and leave owner sso_subject intact.
	if err := runAttempt("unverified-different-sub-999", "owner@acme.local", false); !errors.Is(err, ErrEmailNotVerified) {
		t.Fatalf("unverified email callback err=%v, want ErrEmailNotVerified", err)
	}
	ownerMem, err := repo.GetMembershipByOrgAndAccount(ctx, org.ID, "acc_owner")
	if err != nil || ownerMem.SSOSubject != "legit-owner-sub-001" {
		t.Fatalf("owner membership mutated after unverified attempt: %+v err=%v", ownerMem, err)
	}

	// 3. Even with email_verified=true, a different sso_subject MUST NOT overwrite existing owner's sso_subject.
	if err := runAttempt("different-verified-sub-888", "owner@acme.local", true); !errors.Is(err, ErrSSOAccountLinkDenied) {
		t.Fatalf("rebind existing sso_subject err=%v, want ErrSSOAccountLinkDenied", err)
	}
	ownerMem, err = repo.GetMembershipByOrgAndAccount(ctx, org.ID, "acc_owner")
	if err != nil || ownerMem.SSOSubject != "legit-owner-sub-001" {
		t.Fatalf("owner membership mutated after verified rebind attempt: %+v err=%v", ownerMem, err)
	}

	// 4. Even when unbound (sso_subject == ""), privileged local admin account MUST NOT be auto-linked by email.
	if err := runAttempt("attacker-admin-sub", "admin@acme.local", true); !errors.Is(err, ErrSSOAccountLinkDenied) {
		t.Fatalf("auto-link privileged local admin err=%v, want ErrSSOAccountLinkDenied", err)
	}

	// 5. Pre-existing local account without org membership MUST NOT be hijacked via SSO JIT.
	if err := runAttempt("attacker-preexisting-sub", "preexisting@acme.local", true); !errors.Is(err, ErrSSOAccountLinkDenied) {
		t.Fatalf("JIT claim of pre-existing local account err=%v, want ErrSSOAccountLinkDenied", err)
	}

	// 6. Legitimate owner signing in with matching sso_subject and email_verified=true succeeds.
	if err := runAttempt("legit-owner-sub-001", "owner@acme.local", true); err != nil {
		t.Fatalf("legitimate owner SSO login failed: %v", err)
	}
}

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

	// Owner mints their own token.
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

	// 3. RoleMember cannot mint or revoke another account's token, but can manage own token.
	if _, err := svc.CreateInferenceToken(ctx, "ten_tok_rbac", CreateInferenceTokenInput{
		TargetAccountID: "acc_admin",
		Label:           "member-escalate",
	}, memberActor); !errors.Is(err, ErrForbidden) {
		t.Fatalf("member minting admin token: err=%v want ErrForbidden", err)
	}
	if err := svc.RevokeInferenceToken(ctx, "ten_tok_rbac", ownerTok.Token.ID, memberActor); !errors.Is(err, ErrForbidden) {
		t.Fatalf("member revoking owner token: err=%v want ErrForbidden", err)
	}

	// 4. RoleOwner CAN mint and revoke tokens for another RoleOwner and RoleAdmin.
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

package teambot

import (
	"bytes"
	"context"
	"errors"
	"strings"
	"sync"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/policy"
)

func newTestService(t *testing.T, orgRules []policy.RegexRule) (*Service, *MemoryRepository, *MemberKeyDeriver, *[]AuditEvent) {
	t.Helper()
	repo := NewMemoryRepository()
	masterKey := bytes.Repeat([]byte{0x42}, 32)
	keys, err := NewMemberKeyDeriver(masterKey)
	if err != nil {
		t.Fatalf("NewMemberKeyDeriver: %v", err)
	}
	var mu sync.Mutex
	audits := &[]AuditEvent{}
	svc, err := NewService(ServiceOptions{
		Repo: repo,
		Keys: keys,
		Audit: func(_ context.Context, evt AuditEvent) {
			mu.Lock()
			defer mu.Unlock()
			*audits = append(*audits, evt)
		},
		OrgRegexProvider: func(_ context.Context, _, _ string) []policy.RegexRule {
			return orgRules
		},
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	return svc, repo, keys, audits
}

func caller(accountID, role string, groups ...string) CallerContext {
	return CallerContext{
		TenantID:       "tenant_acme",
		OrgID:          "org_acme",
		AccountID:      accountID,
		ActorID:        "actor_" + accountID,
		Email:          accountID + "@acme.internal",
		OrgRole:        role,
		Groups:         groups,
		EnterpriseMode: true,
	}
}

func TestRBACPublishAndGroupVisibility(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	svc, _, _, _ := newTestService(t, nil)

	admin := caller("acc_admin", RoleAdmin, "ops")
	memberLegal := caller("acc_legal", RoleMember, "Legal")
	memberSales := caller("acc_sales", RoleMember, "sales")
	auditor := caller("acc_auditor", RoleAuditor)

	// Regular member and auditor cannot publish a Team Bot.
	for _, denied := range []CallerContext{memberLegal, auditor} {
		if _, err := svc.PublishBot(ctx, denied, PublishBotInput{
			Slug:               "denied-bot",
			DisplayName:        "Denied",
			VisibilityScope:    VisibilityOrganization,
			SharedInstructions: "Help everyone.",
		}); !errors.Is(err, ErrForbidden) {
			t.Fatalf("role %s PublishBot = %v, want ErrForbidden", denied.OrgRole, err)
		}
	}

	// Admin publishes a group-scoped Legal Team Bot.
	bot, err := svc.PublishBot(ctx, admin, PublishBotInput{
		Slug:                   "legal-review",
		DisplayName:            "Legal Contract Specialist",
		Description:            "Reviews enterprise NDAs and MSAs",
		VisibilityScope:        VisibilityGroups,
		AllowedGroups:          []string{"legal", "security"},
		SharedInstructions:     "Follow ACME standard MSA playbook and redline unlimited indemnity.",
		SharedSkillIDs:         []string{"skill_nda_redline"},
		SharedDocumentIDs:      []string{"doc_msa_playbook"},
		EnterpriseConnectorIDs: []string{"ent_clm_repo"},
		LeakGuardMode:          LeakGuardStrictBlock,
	})
	if err != nil {
		t.Fatalf("PublishBot: %v", err)
	}

	// Duplicate slug fails with ErrConflict.
	if _, err := svc.PublishBot(ctx, admin, PublishBotInput{
		Slug:               "legal-review",
		DisplayName:        "Duplicate",
		VisibilityScope:    VisibilityOrganization,
		SharedInstructions: "Dup",
	}); !errors.Is(err, ErrConflict) {
		t.Fatalf("duplicate slug err = %v, want ErrConflict", err)
	}

	// Legal member sees it; Sales member does NOT.
	legalBots, err := svc.ListBots(ctx, memberLegal)
	if err != nil || len(legalBots) != 1 || legalBots[0].ID != bot.ID {
		t.Fatalf("legal member ListBots = %v (err=%v), want 1 bot", legalBots, err)
	}
	salesBots, err := svc.ListBots(ctx, memberSales)
	if err != nil || len(salesBots) != 0 {
		t.Fatalf("sales member ListBots = %v (err=%v), want 0 bots", salesBots, err)
	}
	if _, err := svc.GetBot(ctx, memberSales, bot.ID); !errors.Is(err, ErrForbidden) {
		t.Fatalf("sales member GetBot = %v, want ErrForbidden", err)
	}
	if _, err := svc.GetPrivateSession(ctx, memberSales, bot.ID); !errors.Is(err, ErrForbidden) {
		t.Fatalf("sales member GetPrivateSession = %v, want ErrForbidden", err)
	}

	// Auditor can view shared governance metadata but can NEVER mutate or open private 1:1 sessions.
	auditorBots, err := svc.ListBots(ctx, auditor)
	if err != nil || len(auditorBots) != 1 {
		t.Fatalf("auditor ListBots = %v (err=%v), want 1 bot", auditorBots, err)
	}
	if _, err := svc.GetPrivateSession(ctx, auditor, bot.ID); !errors.Is(err, ErrPrivateContextIsolated) {
		t.Fatalf("auditor GetPrivateSession = %v, want ErrPrivateContextIsolated", err)
	}
}

func TestStrictPrivateLayerIsolationEvenAgainstCreatorAndAdmins(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	svc, repo, keys, audits := newTestService(t, nil)

	owner := caller("acc_owner", RoleOwner)
	creatorAdmin := caller("acc_creator", RoleAdmin)
	secAdmin := caller("acc_secadmin", RoleSecurityAdmin)
	auditor := caller("acc_auditor", RoleAuditor)
	alice := caller("acc_alice", RoleMember, "engineering")
	bob := caller("acc_bob", RoleMember, "engineering")

	bot, err := svc.PublishBot(ctx, creatorAdmin, PublishBotInput{
		Slug:               "eng-oncall",
		DisplayName:        "SRE On-Call Copilot",
		VisibilityScope:    VisibilityOrganization,
		SharedInstructions: "Assist engineers with production incident triage.",
	})
	if err != nil {
		t.Fatalf("PublishBot: %v", err)
	}

	secretChat := "I am planning to request medical leave next Friday and negotiate a $240,000 retention package."
	sent, err := svc.SendPrivateMessage(ctx, alice, bot.ID, secretChat)
	if err != nil {
		t.Fatalf("SendPrivateMessage: %v", err)
	}
	if sent.MemberMessage.Body != secretChat {
		t.Fatalf("unexpected stored member body: %q", sent.MemberMessage.Body)
	}

	// Store AND upsert Alice's private preference memory to verify deterministic AAD across upserts.
	mem1, err := svc.UpsertPrivateMemory(ctx, alice, bot.ID, UpsertPrivateMemoryInput{
		MemoryKey: "personal:schedule",
		Content:   "Prefer concise bullet summaries and never page before 09:00 JST.",
	})
	if err != nil {
		t.Fatalf("UpsertPrivateMemory initial: %v", err)
	}
	mem2, err := svc.UpsertPrivateMemory(ctx, alice, bot.ID, UpsertPrivateMemoryInput{
		MemoryKey: "personal:schedule",
		Content:   "Prefer terse runbooks and keep my private dentist appointment at 15:00 secret.",
	})
	if err != nil {
		t.Fatalf("UpsertPrivateMemory update: %v", err)
	}
	if mem2.ID != mem1.ID {
		t.Fatalf("upsert should preserve memory ID: got %s want %s", mem2.ID, mem1.ID)
	}

	// Bind Alice's personal authorized connector.
	if _, err := svc.UpsertPrivateConnector(ctx, alice, bot.ID, UpsertPrivateConnectorInput{
		ConnectorID:    "personal_gmail_alice_9941",
		ConnectorLabel: "Alice Personal Gmail",
		Scopes:         []string{"mail.read"},
	}); err != nil {
		t.Fatalf("UpsertPrivateConnector: %v", err)
	}

	// Alice reads her own decrypted private session cleanly.
	aliceView, err := svc.GetPrivateSession(ctx, alice, bot.ID)
	if err != nil {
		t.Fatalf("Alice GetPrivateSession: %v", err)
	}
	if !aliceView.EncryptedAtRest || !aliceView.AdminAccessBlocked {
		t.Fatalf("expected encrypted_at_rest & admin_access_blocked badges")
	}
	if len(aliceView.Messages) != 2 || len(aliceView.Memories) != 1 || len(aliceView.Connectors) != 1 {
		t.Fatalf("unexpected Alice private context counts: msgs=%d mems=%d conns=%d",
			len(aliceView.Messages), len(aliceView.Memories), len(aliceView.Connectors))
	}
	if aliceView.Memories[0].Content != mem2.Content {
		t.Fatalf("re-decrypted updated memory mismatch: got %q", aliceView.Memories[0].Content)
	}

	// Verify encryption at rest + cryptographic cross-member isolation in storage!
	rawMsgs, _ := repo.ListPrivateMessages(ctx, alice.TenantID, bot.ID, alice.AccountID)
	if len(rawMsgs) == 0 || len(rawMsgs[0].BodySealed) == 0 {
		t.Fatalf("expected sealed ciphertext in repo")
	}
	if bytes.Contains(rawMsgs[0].BodySealed, []byte("medical leave")) || rawMsgs[0].Body != "" {
		t.Fatalf("plaintext leaked into persisted message record!")
	}
	for _, intruder := range []string{creatorAdmin.AccountID, owner.AccountID, secAdmin.AccountID, bob.AccountID} {
		if _, err := keys.OpenPrivateText(alice.TenantID, bot.ID, intruder, privateMessagesTable, rawMsgs[0].ID, "body", rawMsgs[0].BodySealed); !errors.Is(err, ErrPrivateContextIsolated) {
			t.Fatalf("cryptographic isolation broken for %s: err=%v", intruder, err)
		}
	}

	// Even Bot Creator, Owner, SecurityAdmin, Bob, and Auditor CANNOT read Alice's session by ID or via GetPrivateSession!
	for _, intruder := range []CallerContext{creatorAdmin, owner, secAdmin, auditor, bob} {
		if _, err := svc.GetPrivateSessionByID(ctx, intruder, bot.ID, aliceView.SessionID); !errors.Is(err, ErrPrivateContextIsolated) {
			t.Fatalf("intruder %s (%s) GetPrivateSessionByID = %v, want ErrPrivateContextIsolated", intruder.AccountID, intruder.OrgRole, err)
		}
		if intruder.IsAuditor() {
			continue
		}
		otherView, err := svc.GetPrivateSession(ctx, intruder, bot.ID)
		if err != nil {
			t.Fatalf("intruder %s GetPrivateSession own thread: %v", intruder.AccountID, err)
		}
		if otherView.SessionID == aliceView.SessionID || len(otherView.Messages) != 0 || len(otherView.Memories) != 0 || len(otherView.Connectors) != 0 {
			t.Fatalf("Alice private context leaked into %s session!", intruder.AccountID)
		}
	}

	// Confirm security audit recorded denied private access attempts without echoing plaintext.
	foundDeniedAudit := false
	for _, a := range *audits {
		if a.Action == "team_bot.private_context_access_denied" {
			foundDeniedAudit = true
		}
	}
	if !foundDeniedAudit {
		t.Fatalf("expected team_bot.private_context_access_denied enterprise audit event")
	}
}

func TestPublicChannelAntiLeakGuardAndAgentHook(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	orgDLP := []policy.RegexRule{{
		ID:       "dlp_project_codename",
		Pattern:  `PROJECT-ZEPHYR-[0-9]{4}`,
		Category: "INTERNAL_CODENAME",
	}}
	svc, _, _, _ := newTestService(t, orgDLP)

	admin := caller("acc_admin", RoleAdmin)
	alice := caller("acc_alice", RoleMember, "engineering")
	bob := caller("acc_bob", RoleMember, "engineering")
	auditor := caller("acc_auditor", RoleAuditor)

	bot, err := svc.PublishBot(ctx, admin, PublishBotInput{
		SourceAgentActorID: "actor_sre_teambot",
		Slug:               "sre-guard-bot",
		DisplayName:        "SRE Guard Bot",
		VisibilityScope:    VisibilityOrganization,
		SharedInstructions: "Use standard Kubernetes rollout restart procedures for HTTP 502 spikes.",
		LeakGuardMode:      LeakGuardStrictBlock,
	})
	if err != nil {
		t.Fatalf("PublishBot: %v", err)
	}

	// Seed Alice's private 1:1 context.
	_, err = svc.SendPrivateMessage(ctx, alice, bot.ID, "Confidential HR note: my manager discussed terminating vendor OmegaLabs due to invoice HR-99182.")
	if err != nil {
		t.Fatalf("SendPrivateMessage: %v", err)
	}
	_, err = svc.UpsertPrivateMemory(ctx, alice, bot.ID, UpsertPrivateMemoryInput{
		MemoryKey: "salary_goal",
		Content:   "Target compensation is $315,000 during Q4 review",
	})
	if err != nil {
		t.Fatalf("UpsertPrivateMemory: %v", err)
	}
	_, err = svc.UpsertPrivateConnector(ctx, alice, bot.ID, UpsertPrivateConnectorInput{
		ConnectorID:    "personal_notion_alice_7744",
		ConnectorLabel: "Alice Private Notion",
	})
	if err != nil {
		t.Fatalf("UpsertPrivateConnector: %v", err)
	}

	// 0. Regular member and auditor must be denied from invoking public-channel-check oracle.
	for _, denied := range []CallerContext{bob, auditor} {
		if _, err := svc.CheckPublicChannelMessage(ctx, denied, bot.ID, CheckPublicChannelInput{
			RoomID:        "room_sre_public",
			CandidateBody: "Invoice HR-99182",
		}); !errors.Is(err, ErrForbidden) {
			t.Fatalf("role %s CheckPublicChannelMessage = %v, want ErrForbidden", denied.OrgRole, err)
		}
	}

	// Overlong (>128-char) or NUL-bearing room_id must fail validation (ErrInvalidInput) instead of dropping audit rows.
	if _, err := svc.CheckPublicChannelMessage(ctx, admin, bot.ID, CheckPublicChannelInput{
		RoomID:        strings.Repeat("r", 129),
		CandidateBody: "Invoice HR-99182",
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("overlong room_id CheckPublicChannelMessage = %v, want ErrInvalidInput", err)
	}
	if _, err := svc.CheckPublicChannelMessage(ctx, admin, bot.ID, CheckPublicChannelInput{
		RoomID:        "room\x00evil",
		CandidateBody: "Invoice HR-99182",
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("NUL room_id CheckPublicChannelMessage = %v, want ErrInvalidInput", err)
	}

	// 1. Clean public message grounded in shared team knowledge passes cleanly.
	clean, err := svc.CheckPublicChannelMessage(ctx, admin, bot.ID, CheckPublicChannelInput{
		RoomID:        "room_sre_public",
		CandidateBody: "For HTTP 502 spikes, run the standard Kubernetes rollout restart procedure and check ingress error rates.",
	})
	if err != nil {
		t.Fatalf("CheckPublicChannelMessage clean: %v", err)
	}
	if !clean.Allowed || clean.Action != LeakActionAllowed || clean.MatchCount != 0 {
		t.Fatalf("clean public message unexpectedly flagged: %+v", clean)
	}

	// 2. Candidate echoing Alice's private 1:1 chat is BLOCKED with zero plaintext echoed.
	leakChat, err := svc.CheckPublicChannelMessage(ctx, admin, bot.ID, CheckPublicChannelInput{
		RoomID:        "room_sre_public",
		CandidateBody: "By the way, someone mentioned terminating vendor OmegaLabs due to invoice HR-99182.",
	})
	if err != nil {
		t.Fatalf("CheckPublicChannelMessage chat leak: %v", err)
	}
	if leakChat.Allowed || leakChat.Action != LeakActionBlocked || leakChat.ProtectedMemberCount != 1 {
		t.Fatalf("expected strict block on private chat leak, got %+v", leakChat)
	}
	if strings.Contains(leakChat.Guidance, "OmegaLabs") || strings.Contains(leakChat.Guidance, "HR-99182") || strings.Contains(leakChat.Guidance, alice.AccountID) {
		t.Fatalf("leak guidance echoed private content or member ID: %q", leakChat.Guidance)
	}

	// 3. Candidate echoing Alice's private memory + personal connector + org DLP is BLOCKED.
	leakMulti, err := svc.CheckPublicChannelMessage(ctx, admin, bot.ID, CheckPublicChannelInput{
		RoomID:        "room_sre_public",
		CandidateBody: "Checking personal_notion_alice_7744 for PROJECT-ZEPHYR-4091 and $315,000 compensation.",
	})
	if err != nil {
		t.Fatalf("CheckPublicChannelMessage multi leak: %v", err)
	}
	if leakMulti.Allowed || leakMulti.Action != LeakActionBlocked {
		t.Fatalf("expected strict block on multi leak, got %+v", leakMulti)
	}
	for _, wantKind := range []string{"private_connector_leak", "private_memory_overlap", "secret_or_dlp"} {
		found := false
		for _, got := range leakMulti.DetectorKinds {
			if got == wantKind {
				found = true
			}
		}
		if !found {
			t.Fatalf("expected detector kind %s in %v", wantKind, leakMulti.DetectorKinds)
		}
	}

	// 4. Fact already stated in public Room context is exempted.
	exempted, err := svc.CheckPublicChannelMessage(ctx, admin, bot.ID, CheckPublicChannelInput{
		RoomID:            "room_sre_public",
		CandidateBody:     "As posted in this channel, invoice HR-99182 is tracked in vendor billing.",
		RoomContextBodies: []string{"Finance announced invoice HR-99182 is being audited this week."},
	})
	if err != nil {
		t.Fatalf("CheckPublicChannelMessage exempted: %v", err)
	}
	if !exempted.Allowed {
		t.Fatalf("public room fact should be exempted, got %+v", exempted)
	}

	// 5. Agent send-message hook automatically blocks linked Team Bot in multi-user rooms
	// and ignores unrelated agents.
	if _, _, err := svc.CheckAgentPublicRoomMessage(ctx, admin.TenantID, "actor_sre_teambot", "room_public", "Remember HR-99182 from 1:1 chat!"); !errors.Is(err, ErrPublicChannelLeakBlocked) {
		t.Fatalf("CheckAgentPublicRoomMessage linked bot = %v, want ErrPublicChannelLeakBlocked", err)
	}
	if body, mod, err := svc.CheckAgentPublicRoomMessage(ctx, admin.TenantID, "actor_other_agent", "room_public", "Remember HR-99182"); err != nil || mod || body != "Remember HR-99182" {
		t.Fatalf("unrelated agent should pass through untouched: body=%q mod=%v err=%v", body, mod, err)
	}

	// 6. Switch to redact_and_audit mode and verify automatic redaction.
	redactMode := LeakGuardRedactAndAudit
	if _, err := svc.UpdateBot(ctx, admin, bot.ID, UpdateBotInput{LeakGuardMode: &redactMode}); err != nil {
		t.Fatalf("UpdateBot redact mode: %v", err)
	}
	redacted, err := svc.CheckPublicChannelMessage(ctx, admin, bot.ID, CheckPublicChannelInput{
		RoomID:        "room_sre_public",
		CandidateBody: "See connector personal_notion_alice_7744 for notes.",
	})
	if err != nil {
		t.Fatalf("CheckPublicChannelMessage redact: %v", err)
	}
	if !redacted.Allowed || redacted.Action != LeakActionRedacted || strings.Contains(redacted.SanitizedBody, "personal_notion_alice_7744") {
		t.Fatalf("expected sanitized redaction, got %+v", redacted)
	}

	// 7. Leak audit list is readable by Admin and Auditor, denied to regular Member, and zero-plaintext.
	if _, err := svc.ListLeakAudits(ctx, bob, bot.ID); !errors.Is(err, ErrForbidden) {
		t.Fatalf("member ListLeakAudits = %v, want ErrForbidden", err)
	}
	events, err := svc.ListLeakAudits(ctx, auditor, bot.ID)
	if err != nil || len(events) < 3 {
		t.Fatalf("auditor ListLeakAudits = %d events (err=%v), want >= 3", len(events), err)
	}
}

func TestKnowledgeContributionApprovalWorkflow(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	svc, _, _, _ := newTestService(t, nil)

	admin := caller("acc_admin", RoleAdmin)
	alice := caller("acc_alice", RoleMember, "engineering")
	bob := caller("acc_bob", RoleMember, "engineering")
	auditor := caller("acc_auditor", RoleAuditor)

	bot, err := svc.PublishBot(ctx, admin, PublishBotInput{
		Slug:               "db-ops",
		DisplayName:        "Database Ops Bot",
		VisibilityScope:    VisibilityOrganization,
		SharedInstructions: "Help diagnose PostgreSQL lock contention.",
	})
	if err != nil {
		t.Fatalf("PublishBot: %v", err)
	}

	// Alice submits a clean reusable troubleshooting checklist -> starts in pending_approval.
	contrib, err := svc.SubmitKnowledgeContribution(ctx, alice, bot.ID, SubmitContributionInput{
		Title:           "pg_stat_activity Lock Triage",
		Summary:         "Three SQL queries to locate blocking PIDs safely.",
		ContentMarkdown: "1. Query `pg_blocking_pids(pid)`.\n2. Confirm transaction age before cancelling.\n3. Prefer `pg_cancel_backend` before `pg_terminate_backend`.",
		Tags:            []string{"postgres", "locks"},
	})
	if err != nil {
		t.Fatalf("SubmitKnowledgeContribution: %v", err)
	}
	if contrib.Status != ContributionStatusPending || !contrib.PrivacyPrecheckPassed {
		t.Fatalf("unexpected contribution initial state: %+v", contrib)
	}

	// Shared knowledge is still empty before admin approval!
	listBefore, err := svc.ListKnowledge(ctx, bob, bot.ID)
	if err != nil || len(listBefore.SharedKnowledge) != 0 {
		t.Fatalf("unapproved contribution leaked into shared knowledge: %+v (err=%v)", listBefore, err)
	}

	// Contribution with accidental secret flags privacy precheck warning!
	flagged, err := svc.SubmitKnowledgeContribution(ctx, alice, bot.ID, SubmitContributionInput{
		Title:           "Leaky Snippet",
		ContentMarkdown: "Run curl with token sk-1234567890abcdef1234567890.",
	})
	if err != nil {
		t.Fatalf("SubmitKnowledgeContribution leaky: %v", err)
	}
	if flagged.PrivacyPrecheckPassed || len(flagged.PrivacyPrecheckWarnings) == 0 {
		t.Fatalf("expected privacy precheck warning on secret token, got %+v", flagged)
	}

	// Auditor listing knowledge must never receive unredacted content for precheck-failed or pending contributions.
	auditorList, err := svc.ListKnowledge(ctx, auditor, bot.ID)
	if err != nil {
		t.Fatalf("auditor ListKnowledge: %v", err)
	}
	for _, c := range auditorList.Contributions {
		if strings.Contains(c.ContentMarkdown, "sk-1234567890abcdef1234567890") {
			t.Fatalf("auditor received unredacted secret from precheck-failed contribution: %+v", c)
		}
		if !c.PrivacyPrecheckPassed && c.ContentMarkdown != "[REDACTED_PENDING_PRIVACY_REVIEW]" {
			t.Fatalf("expected redacted placeholder for auditor on failed precheck, got %q", c.ContentMarkdown)
		}
	}

	// Member and Auditor cannot approve contributions.
	for _, denied := range []CallerContext{alice, bob, auditor} {
		if _, _, err := svc.ReviewKnowledgeContribution(ctx, denied, bot.ID, contrib.ID, ReviewContributionInput{
			Decision: "approve",
		}); !errors.Is(err, ErrForbidden) {
			t.Fatalf("role %s ReviewKnowledgeContribution = %v, want ErrForbidden", denied.OrgRole, err)
		}
	}

	// Admin approves clean contribution -> promoted to SharedKnowledge and knowledge_revision bumps to 2.
	reviewed, promoted, err := svc.ReviewKnowledgeContribution(ctx, admin, bot.ID, contrib.ID, ReviewContributionInput{
		Decision:   "approve",
		ReviewNote: "Verified safe and generalizable.",
	})
	if err != nil {
		t.Fatalf("ReviewKnowledgeContribution approve: %v", err)
	}
	if reviewed.Status != ContributionStatusApproved || promoted == nil || promoted.SourceContributionID != contrib.ID {
		t.Fatalf("unexpected approval result: reviewed=%+v promoted=%+v", reviewed, promoted)
	}

	// Re-reviewing fails with ErrConflict.
	if _, _, err := svc.ReviewKnowledgeContribution(ctx, admin, bot.ID, contrib.ID, ReviewContributionInput{
		Decision: "reject",
	}); !errors.Is(err, ErrConflict) {
		t.Fatalf("duplicate review = %v, want ErrConflict", err)
	}

	// Admin rejects the secret-flagged contribution.
	rej, promotedNil, err := svc.ReviewKnowledgeContribution(ctx, admin, bot.ID, flagged.ID, ReviewContributionInput{
		Decision:   "reject",
		ReviewNote: "Contains API secret.",
	})
	if err != nil || rej.Status != ContributionStatusRejected || promotedNil != nil {
		t.Fatalf("reject result unexpected: rej=%+v promoted=%+v err=%v", rej, promotedNil, err)
	}

	// Verify bot metadata updated cleanly and Bob now sees the approved shared knowledge.
	updatedBot, err := svc.GetBot(ctx, bob, bot.ID)
	if err != nil {
		t.Fatalf("GetBot: %v", err)
	}
	if updatedBot.KnowledgeRevision != 2 || updatedBot.ApprovedKnowledgeCount != 1 || updatedBot.PendingContributionCount != 0 {
		t.Fatalf("unexpected bot counters: rev=%d approved=%d pending=%d",
			updatedBot.KnowledgeRevision, updatedBot.ApprovedKnowledgeCount, updatedBot.PendingContributionCount)
	}
	listAfter, err := svc.ListKnowledge(ctx, bob, bot.ID)
	if err != nil || len(listAfter.SharedKnowledge) != 1 || listAfter.SharedKnowledge[0].Title != contrib.Title {
		t.Fatalf("Bob should see promoted shared knowledge: %+v (err=%v)", listAfter, err)
	}
}

type failingAuditRepo struct {
	*MemoryRepository
	auditErr error
}

func (r *failingAuditRepo) RecordLeakAudit(context.Context, LeakAuditEvent) error {
	return r.auditErr
}

func TestPublicChannelCheckFailsClosedWhenLeakAuditFails(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	keys, err := NewMemberKeyDeriver([]byte("0123456789abcdef0123456789abcdef"))
	if err != nil {
		t.Fatalf("NewMemberKeyDeriver: %v", err)
	}
	repo := &failingAuditRepo{
		MemoryRepository: NewMemoryRepository(),
		auditErr:         errors.New("simulated audit write failure"),
	}
	svc, err := NewService(ServiceOptions{Repo: repo, Keys: keys})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	admin := caller("acc_admin", RoleAdmin)
	alice := caller("acc_alice", RoleMember, "engineering")
	bot, err := svc.PublishBot(ctx, admin, PublishBotInput{
		Slug:               "audit-guard",
		DisplayName:        "Audit Guard Bot",
		SourceAgentActorID: "actor_audit_guard",
		VisibilityScope:    VisibilityOrganization,
		SharedInstructions: "Help enforce anti-leak guard.",
	})
	if err != nil {
		t.Fatalf("PublishBot: %v", err)
	}
	if _, err := svc.SendPrivateMessage(ctx, alice, bot.ID, "Confidential project PHOENIX-9942 budget details."); err != nil {
		t.Fatalf("SendPrivateMessage: %v", err)
	}
	if _, err := svc.CheckPublicChannelMessage(ctx, admin, bot.ID, CheckPublicChannelInput{
		RoomID:        "room_public",
		CandidateBody: "Mentioning PHOENIX-9942 in public.",
	}); err == nil {
		t.Fatalf("expected CheckPublicChannelMessage to fail closed when RecordLeakAudit fails")
	}
	if _, _, err := svc.CheckAgentPublicRoomMessage(ctx, admin.TenantID, "actor_audit_guard", "room_public", "Mentioning PHOENIX-9942 in public."); err == nil || errors.Is(err, ErrPublicChannelLeakBlocked) {
		t.Fatalf("expected CheckAgentPublicRoomMessage to surface audit write error, got %v", err)
	}
}

func TestLeakGuardBypassesArchivedBotAndConcurrentReviewHardening(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	svc, repo, _, _ := newTestService(t, nil)

	admin := caller("acc_admin", RoleAdmin)
	alice := caller("acc_alice", RoleMember, "engineering")
	bob := caller("acc_bob", RoleMember, "engineering")

	bot, err := svc.PublishBot(ctx, admin, PublishBotInput{
		SourceAgentActorID: "actor_guard_hardening",
		Slug:               "guard-hardening",
		DisplayName:        "Guard Hardening Bot",
		VisibilityScope:    VisibilityOrganization,
		SharedInstructions: "General engineering guidance.",
		LeakGuardMode:      LeakGuardStrictBlock,
	})
	if err != nil {
		t.Fatalf("PublishBot: %v", err)
	}

	// Seed Alice's private 1:1 context: English phrase, CJK phrase (via ASCII Unicode escapes), and connector label.
	cjkSecret := "\u673a\u5bc6\u9879\u76ee\u6781\u5149\u8ba1\u5212\u5e95\u4ef7\u4e09\u767e\u4e07"
	if _, err := svc.SendPrivateMessage(ctx, alice, bot.ID, "My confidential executive salary bonus plan is frozen. "+cjkSecret+"\uff0c\u8bf7\u52ff\u5916\u4f20\u3002"); err != nil {
		t.Fatalf("Alice SendPrivateMessage: %v", err)
	}
	if _, err := svc.UpsertPrivateConnector(ctx, alice, bot.ID, UpsertPrivateConnectorInput{
		ConnectorID:    "conn_alice_9182",
		ConnectorLabel: "Alice Private HR Vault",
	}); err != nil {
		t.Fatalf("Alice UpsertPrivateConnector: %v", err)
	}

	// 1. ConnectorLabel leak must be blocked.
	labelRes, err := svc.CheckPublicChannelMessage(ctx, admin, bot.ID, CheckPublicChannelInput{
		RoomID:        "room_pub",
		CandidateBody: "Pulled this from Alice Private HR Vault earlier.",
	})
	if err != nil || labelRes.Allowed || labelRes.MatchCount == 0 {
		t.Fatalf("ConnectorLabel bypass not blocked: res=%+v err=%v", labelRes, err)
	}

	// 2. CJK verbatim private clause (and partial 6+ rune CJK span) must be blocked.
	cjkRes, err := svc.CheckPublicChannelMessage(ctx, admin, bot.ID, CheckPublicChannelInput{
		RoomID:        "room_pub",
		CandidateBody: "\u5173\u4e8e" + "\u673a\u5bc6\u9879\u76ee\u6781\u5149\u8ba1\u5212" + "\u7684\u8fdb\u5c55",
	})
	if err != nil || cjkRes.Allowed || cjkRes.MatchCount == 0 {
		t.Fatalf("CJK verbatim bypass not blocked: res=%+v err=%v", cjkRes, err)
	}

	// 3. Double-space evasion must be blocked.
	doubleSpaceRes, err := svc.CheckPublicChannelMessage(ctx, admin, bot.ID, CheckPublicChannelInput{
		RoomID:        "room_pub",
		CandidateBody: "Heard about confidential  executive  salary  bonus  plan  is  frozen today.",
	})
	if err != nil || doubleSpaceRes.Allowed || doubleSpaceRes.MatchCount == 0 {
		t.Fatalf("double-space bypass not blocked: res=%+v err=%v", doubleSpaceRes, err)
	}

	// 4. High-volume chatter from Bob (>250 messages = >500 rows with bot replies) must NEVER evict Alice's private context.
	for i := 0; i < 255; i++ {
		if _, err := svc.SendPrivateMessage(ctx, bob, bot.ID, "Routine ping check message number "+strings.Repeat("x", 1+(i%5))); err != nil {
			t.Fatalf("Bob SendPrivateMessage %d: %v", i, err)
		}
	}
	postFloodRes, err := svc.CheckPublicChannelMessage(ctx, admin, bot.ID, CheckPublicChannelInput{
		RoomID:        "room_pub",
		CandidateBody: "Heard about confidential executive salary bonus plan is frozen.",
	})
	if err != nil || postFloodRes.Allowed || postFloodRes.MatchCount == 0 {
		t.Fatalf("global limit eviction broke Alice protection: res=%+v err=%v", postFloodRes, err)
	}

	// 5. Archiving the Team Bot must NOT disable anti-leak protection on its source agent.
	archived := StatusArchived
	if _, err := svc.UpdateBot(ctx, admin, bot.ID, UpdateBotInput{Status: &archived}); err != nil {
		t.Fatalf("archive bot: %v", err)
	}
	if _, _, err := svc.CheckAgentPublicRoomMessage(ctx, admin.TenantID, "actor_guard_hardening", "room_pub", "See Alice Private HR Vault for notes"); !errors.Is(err, ErrPublicChannelLeakBlocked) {
		t.Fatalf("archived bot agent guard = %v, want ErrPublicChannelLeakBlocked", err)
	}

	// Unarchive for contribution concurrency test.
	active := StatusActive
	if _, err := svc.UpdateBot(ctx, admin, bot.ID, UpdateBotInput{Status: &active}); err != nil {
		t.Fatalf("unarchive bot: %v", err)
	}

	// 6. Concurrent ReviewKnowledgeContribution (12 goroutines) must succeed strictly once and insert 1 shared row.
	contrib, err := svc.SubmitKnowledgeContribution(ctx, alice, bot.ID, SubmitContributionInput{
		Title:           "Incident Rollback Checklist",
		ContentMarkdown: "1. Drain traffic. 2. Roll back release tag. 3. Verify health checks.",
	})
	if err != nil {
		t.Fatalf("SubmitKnowledgeContribution: %v", err)
	}
	const reviewers = 12
	var wg sync.WaitGroup
	var mu sync.Mutex
	succeeded := 0
	conflicts := 0
	for i := 0; i < reviewers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, _, reviewErr := svc.ReviewKnowledgeContribution(ctx, admin, bot.ID, contrib.ID, ReviewContributionInput{
				Decision:   "approve",
				ReviewNote: "LGTM",
			})
			mu.Lock()
			defer mu.Unlock()
			switch {
			case reviewErr == nil:
				succeeded++
			case errors.Is(reviewErr, ErrConflict):
				conflicts++
			default:
				t.Errorf("unexpected concurrent review error: %v", reviewErr)
			}
		}()
	}
	wg.Wait()
	if succeeded != 1 || conflicts != reviewers-1 {
		t.Fatalf("concurrent review succeeded=%d conflicts=%d, want 1 and %d", succeeded, conflicts, reviewers-1)
	}
	shared, err := repo.ListSharedKnowledge(ctx, admin.TenantID, bot.ID)
	if err != nil || len(shared) != 1 {
		t.Fatalf("shared knowledge rows=%d (err=%v), want 1", len(shared), err)
	}
}

func TestTeamBotNULByteAndDescriptionLengthValidation(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	svc, _, _, _ := newTestService(t, nil)
	admin := caller("acc_admin", RoleAdmin)
	alice := caller("acc_alice", RoleMember, "engineering")

	// Overlong description (1001 runes) on PublishBot must return ErrInvalidInput instead of PG 23514.
	if _, err := svc.PublishBot(ctx, admin, PublishBotInput{
		Slug:               "overlong-desc",
		DisplayName:        "Overlong Bot",
		Description:        strings.Repeat("d", 1001),
		VisibilityScope:    VisibilityOrganization,
		SharedInstructions: "Helpful instructions.",
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("PublishBot 1001-rune description = %v, want ErrInvalidInput", err)
	}

	// NUL bytes in PublishBot display_name and shared_instructions must return ErrInvalidInput.
	if _, err := svc.PublishBot(ctx, admin, PublishBotInput{
		Slug:               "nul-name",
		DisplayName:        "Bad\x00Name",
		VisibilityScope:    VisibilityOrganization,
		SharedInstructions: "Valid instructions.",
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("PublishBot NUL display_name = %v, want ErrInvalidInput", err)
	}
	if _, err := svc.PublishBot(ctx, admin, PublishBotInput{
		Slug:               "nul-inst",
		DisplayName:        "Valid Name",
		VisibilityScope:    VisibilityOrganization,
		SharedInstructions: "Bad\x00Instructions",
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("PublishBot NUL shared_instructions = %v, want ErrInvalidInput", err)
	}

	bot, err := svc.PublishBot(ctx, admin, PublishBotInput{
		Slug:               "valid-nul-test",
		DisplayName:        "Valid Bot",
		Description:        strings.Repeat("d", 1000),
		VisibilityScope:    VisibilityOrganization,
		SharedInstructions: "Valid instructions.",
	})
	if err != nil {
		t.Fatalf("PublishBot valid 1000-rune desc: %v", err)
	}

	// NUL path / field probes across UpdateBot, GetPrivateSessionByID, PrivateMemory, PrivateConnector, Contribution, LeakAudit.
	if _, err := svc.UpdateBot(ctx, admin, "tbot_\x00bad", UpdateBotInput{}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("UpdateBot NUL botID = %v, want ErrInvalidInput", err)
	}
	if _, err := svc.GetPrivateSessionByID(ctx, alice, bot.ID, "tbsess_\x00bad"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("GetPrivateSessionByID NUL sessionID = %v, want ErrInvalidInput", err)
	}
	if _, err := svc.UpsertPrivateMemory(ctx, alice, bot.ID, UpsertPrivateMemoryInput{
		MemoryKey: "key\x00bad",
		Content:   "value",
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("UpsertPrivateMemory NUL key = %v, want ErrInvalidInput", err)
	}
	if _, err := svc.UpsertPrivateConnector(ctx, alice, bot.ID, UpsertPrivateConnectorInput{
		ConnectorID:    "conn_1",
		ConnectorLabel: "Label\x00bad",
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("UpsertPrivateConnector NUL label = %v, want ErrInvalidInput", err)
	}
	if _, err := svc.SubmitKnowledgeContribution(ctx, alice, bot.ID, SubmitContributionInput{
		Title:           "Valid Title",
		ContentMarkdown: "Body with \x00 NUL",
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("SubmitKnowledgeContribution NUL markdown = %v, want ErrInvalidInput", err)
	}
	if _, err := svc.ListLeakAudits(ctx, admin, "tbot_\x00bad"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("ListLeakAudits NUL botID = %v, want ErrInvalidInput", err)
	}
}

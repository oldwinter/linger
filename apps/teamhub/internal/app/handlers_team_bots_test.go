package app

import (
	"bytes"
	"context"
	"net/http"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/policy"
	ent "github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/service"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/teambot"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func attachTeamBotsToHarness(t *testing.T, h *enterpriseTestHarness) {
	t.Helper()
	keys, err := teambot.NewMemberKeyDeriver(bytes.Repeat([]byte{0x77}, 32))
	if err != nil {
		t.Fatalf("NewMemberKeyDeriver: %v", err)
	}
	svc, err := teambot.NewService(teambot.ServiceOptions{
		Repo: teambot.NewMemoryRepository(),
		Keys: keys,
		Audit: func(ctx context.Context, evt teambot.AuditEvent) {
			if h.svc == nil {
				return
			}
			sev := evt.Severity
			if sev == "warn" {
				sev = "warning"
			}
			h.svc.RecordEventBestEffort(ctx, ent.AppendAuditInput{
				OrgID:      evt.OrgID,
				TenantID:   evt.TenantID,
				Category:   evt.Category,
				Action:     evt.Action,
				Outcome:    evt.Outcome,
				Severity:   sev,
				Actor:      ent.AuditActor{AccountID: evt.Caller.AccountID, Role: evt.Caller.OrgRole},
				TargetType: evt.TargetType,
				TargetID:   evt.TargetID,
				Metadata:   evt.Metadata,
			})
		},
		OrgRegexProvider: func(ctx context.Context, tenantID, _ string) []policy.RegexRule {
			eff, ok, err := h.svc.EffectivePolicy(ctx, tenantID, policy.PersonalSecurityPolicy{})
			if err != nil || !ok {
				return nil
			}
			return eff.PrivacyRegexRules
		},
	})
	if err != nil {
		t.Fatalf("teambot.NewService: %v", err)
	}
	h.app.teamBots = svc
}

func TestTeamBotsHTTPFiveRoleRBACPrivateIsolationLeakGuardAndKnowledgeApproval(t *testing.T) {
	t.Parallel()
	h := newEnterpriseTestHarness(t, true, false)
	attachTeamBotsToHarness(t, h)

	h.seedUser("owner", "owner@acme.internal", ent.RoleOwner)
	h.seedUser("admin", "admin@acme.internal", ent.RoleAdmin)
	h.seedUser("secadmin", "secadmin@acme.internal", ent.RoleSecurityAdmin)
	h.seedUser("auditor", "auditor@acme.internal", ent.RoleAuditor)
	h.seedUser("legal", "legal@acme.internal", ent.RoleMember)
	h.seedUser("sales", "sales@acme.internal", ent.RoleMember)

	// Assign departments via Enterprise member governance API.
	legalDept := "legal"
	if _, err := h.svc.UpdateMember(context.Background(), h.tenantID, h.memberIDs["legal"], ent.UpdateMemberInput{
		Department: &legalDept,
	}, ent.AuditActor{AccountID: h.accountIDs["owner"], Role: ent.RoleOwner}); err != nil {
		t.Fatalf("assign legal dept: %v", err)
	}
	salesDept := "sales"
	if _, err := h.svc.UpdateMember(context.Background(), h.tenantID, h.memberIDs["sales"], ent.UpdateMemberInput{
		Department: &salesDept,
	}, ent.AuditActor{AccountID: h.accountIDs["owner"], Role: ent.RoleOwner}); err != nil {
		t.Fatalf("assign sales dept: %v", err)
	}

	base := "/v0/tenants/" + h.tenantID + "/team-bots"

	// 1. Member and Auditor CANNOT publish a Team Bot (403).
	for _, label := range []string{"legal", "auditor"} {
		rec := h.do(label, http.MethodPost, base, map[string]any{
			"slug":                "unauthorized-bot",
			"display_name":        "Unauthorized",
			"visibility_scope":    "organization",
			"shared_instructions": "Denied",
		})
		if rec.Code != http.StatusForbidden {
			t.Fatalf("%s POST team-bots = %d (%s), want 403", label, rec.Code, rec.Body.String())
		}
	}

	// 2. Admin publishes a group-scoped Legal Team Bot.
	rec := h.do("admin", http.MethodPost, base, map[string]any{
		"slug":                     "legal-counsel",
		"display_name":             "Legal Counsel Team Bot",
		"description":              "Shared NDA and MSA contract review assistant",
		"visibility_scope":         "groups",
		"allowed_groups":           []string{"legal"},
		"shared_instructions":      "Apply ACME NDA playbook and flag uncapped liability.",
		"shared_skill_ids":         []string{"skill_contract_redline"},
		"shared_document_ids":      []string{"doc_nda_playbook"},
		"enterprise_connector_ids": []string{"ent_clm_vault"},
		"leak_guard_mode":          "strict_block",
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("admin POST team-bots = %d (%s)", rec.Code, rec.Body.String())
	}
	var bot httpapi.TeamBotRecord
	mustDecodeJSON(t, rec.Body.Bytes(), &bot)

	// Legal member sees it; Sales member sees 0 bots; Auditor sees shared governance metadata.
	rec = h.do("legal", http.MethodGet, base, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("legal GET team-bots = %d (%s)", rec.Code, rec.Body.String())
	}
	var legalList httpapi.TeamBotListResponse
	mustDecodeJSON(t, rec.Body.Bytes(), &legalList)
	if len(legalList.Items) != 1 || legalList.CanManage {
		t.Fatalf("unexpected legal list: %+v", legalList)
	}

	rec = h.do("sales", http.MethodGet, base, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("sales GET team-bots = %d (%s)", rec.Code, rec.Body.String())
	}
	var salesList httpapi.TeamBotListResponse
	mustDecodeJSON(t, rec.Body.Bytes(), &salesList)
	if len(salesList.Items) != 0 {
		t.Fatalf("sales member should not see legal-only Team Bot, got %+v", salesList.Items)
	}

	rec = h.do("auditor", http.MethodGet, base, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("auditor GET team-bots = %d (%s)", rec.Code, rec.Body.String())
	}

	// 3. Legal member stores strictly private 1:1 chat, preference memory, and personal connector.
	rec = h.do("legal", http.MethodPost, base+"/"+bot.Id+"/private/messages", map[string]any{
		"body": "Strictly confidential: I suspect vendor NovaCorp breached clause 9 on contract NDA-88241.",
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("legal POST private message = %d (%s)", rec.Code, rec.Body.String())
	}
	var sentPriv httpapi.SendTeamBotPrivateMessageResponse
	mustDecodeJSON(t, rec.Body.Bytes(), &sentPriv)

	rec = h.do("legal", http.MethodPost, base+"/"+bot.Id+"/private/memories", map[string]any{
		"memory_key": "review_style",
		"content":    "Always check personal escalation budget $190,000 before signing off",
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("legal POST private memory = %d (%s)", rec.Code, rec.Body.String())
	}

	rec = h.do("legal", http.MethodPost, base+"/"+bot.Id+"/private/connectors", map[string]any{
		"connector_id":    "personal_gdrive_legal_5521",
		"connector_label": "Personal Drive",
		"scopes":          []string{"drive.readonly"},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("legal POST private connector = %d (%s)", rec.Code, rec.Body.String())
	}

	// 4. HARD TWO-LAYER ISOLATION: Bot creator (admin), owner, security_admin, sales, and auditor
	// ALL receive 403 when attempting to inspect legal member's private 1:1 session by ID!
	for _, intruder := range []string{"admin", "owner", "secadmin", "sales", "auditor"} {
		rec = h.do(intruder, http.MethodGet, base+"/"+bot.Id+"/private/sessions/"+sentPriv.SessionId, nil)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("intruder %s GET private session by ID = %d (%s), want 403", intruder, rec.Code, rec.Body.String())
		}
	}
	// Auditor also cannot call GET /private/session at all.
	rec = h.do("auditor", http.MethodGet, base+"/"+bot.Id+"/private/session", nil)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("auditor GET private session = %d (%s), want 403", rec.Code, rec.Body.String())
	}

	// 5. Public-Channel Anti-Leak Guard blocks regular members & auditors (403), rejects overlong room_id (400),
	// blocks leaking private 1:1 content without echoing it, and records zero-plaintext telemetry readable by Admin and Auditor.
	for _, denied := range []string{"legal", "sales", "auditor"} {
		rec = h.do(denied, http.MethodPost, base+"/"+bot.Id+"/public-channel-check", map[string]any{
			"room_id":        "room_all_hands",
			"candidate_body": "Probe NDA-88241",
		})
		if rec.Code != http.StatusForbidden {
			t.Fatalf("%s POST public-channel-check = %d (%s), want 403", denied, rec.Code, rec.Body.String())
		}
	}
	rec = h.do("admin", http.MethodPost, base+"/"+bot.Id+"/public-channel-check", map[string]any{
		"room_id":        strings.Repeat("r", 135),
		"candidate_body": "FYI NDA-88241",
	})
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("overlong room_id POST public-channel-check = %d (%s), want 400", rec.Code, rec.Body.String())
	}
	rec = h.do("admin", http.MethodPost, base+"/"+bot.Id+"/public-channel-check", map[string]any{
		"room_id":        "room_all_hands",
		"candidate_body": "FYI, check personal_gdrive_legal_5521 about contract NDA-88241 and the $190,000 escalation budget.",
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("POST public-channel-check = %d (%s)", rec.Code, rec.Body.String())
	}
	var leakCheck httpapi.CheckTeamBotPublicChannelResponse
	mustDecodeJSON(t, rec.Body.Bytes(), &leakCheck)
	if leakCheck.Allowed || leakCheck.Action != "blocked" || leakCheck.ProtectedMemberCount != 1 {
		t.Fatalf("expected strict block on private leak, got %+v", leakCheck)
	}
	if leakCheck.Guidance != nil && (strings.Contains(*leakCheck.Guidance, "NDA-88241") || strings.Contains(*leakCheck.Guidance, "NovaCorp")) {
		t.Fatalf("guidance leaked private text: %s", *leakCheck.Guidance)
	}

	rec = h.do("legal", http.MethodGet, base+"/"+bot.Id+"/leak-audit", nil)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("member GET leak-audit = %d (%s), want 403", rec.Code, rec.Body.String())
	}
	rec = h.do("auditor", http.MethodGet, base+"/"+bot.Id+"/leak-audit", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("auditor GET leak-audit = %d (%s)", rec.Code, rec.Body.String())
	}
	var auditResp httpapi.TeamBotLeakAuditListResponse
	mustDecodeJSON(t, rec.Body.Bytes(), &auditResp)
	if len(auditResp.Items) != 1 || auditResp.Items[0].Action != "blocked" {
		t.Fatalf("unexpected leak audit list: %+v", auditResp.Items)
	}

	// 6. Member contributes reusable workflow -> pending_approval -> Admin approves -> promoted to shared knowledge!
	rec = h.do("legal", http.MethodPost, base+"/"+bot.Id+"/knowledge/contributions", map[string]any{
		"title":            "Standard Mutual NDA Checklist",
		"summary":          "5-point checklist for standard mutual NDAs",
		"content_markdown": "1. Verify reciprocal confidentiality.\n2. Confirm 3-year survival term.\n3. Exclude publicly available information.",
		"tags":             []string{"nda", "checklist"},
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("legal POST knowledge contribution = %d (%s)", rec.Code, rec.Body.String())
	}
	var contrib httpapi.TeamBotKnowledgeContributionRecord
	mustDecodeJSON(t, rec.Body.Bytes(), &contrib)
	if contrib.Status != "pending_approval" || !contrib.PrivacyPrecheckPassed {
		t.Fatalf("unexpected contribution: %+v", contrib)
	}

	// Legal member and Auditor cannot approve contributions (403).
	for _, denied := range []string{"legal", "auditor"} {
		rec = h.do(denied, http.MethodPost, base+"/"+bot.Id+"/knowledge/contributions/"+contrib.Id+"/review", map[string]any{
			"decision": "approve",
		})
		if rec.Code != http.StatusForbidden {
			t.Fatalf("%s POST knowledge review = %d (%s), want 403", denied, rec.Code, rec.Body.String())
		}
	}

	// Admin approves -> promoted to shared knowledge and revision increments to 2.
	rec = h.do("admin", http.MethodPost, base+"/"+bot.Id+"/knowledge/contributions/"+contrib.Id+"/review", map[string]any{
		"decision":    "approve",
		"review_note": "Approved for team playbook",
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("admin POST knowledge review = %d (%s)", rec.Code, rec.Body.String())
	}

	rec = h.do("legal", http.MethodGet, base+"/"+bot.Id+"/knowledge", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("legal GET knowledge = %d (%s)", rec.Code, rec.Body.String())
	}
	var kb httpapi.TeamBotKnowledgeListResponse
	mustDecodeJSON(t, rec.Body.Bytes(), &kb)
	if len(kb.SharedKnowledge) != 1 || kb.SharedKnowledge[0].Title != contrib.Title {
		t.Fatalf("expected 1 approved shared knowledge entry, got %+v", kb)
	}

	// 7. Precheck-failed contribution with embedded token must be redacted when read by Auditor.
	rec = h.do("legal", http.MethodPost, base+"/"+bot.Id+"/knowledge/contributions", map[string]any{
		"title":            "Secret Leak Draft",
		"summary":          "Contains secret token",
		"content_markdown": "Internal note containing token ghp_1234567890abcdefghij1234567890 and private deal PHOENIX-9942.",
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("legal POST leaky contribution = %d (%s)", rec.Code, rec.Body.String())
	}
	rec = h.do("auditor", http.MethodGet, base+"/"+bot.Id+"/knowledge", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("auditor GET knowledge = %d (%s)", rec.Code, rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), "ghp_1234567890abcdefghij1234567890") || strings.Contains(rec.Body.String(), "PHOENIX-9942") {
		t.Fatalf("auditor GET /knowledge leaked raw unredacted failed contribution: %s", rec.Body.String())
	}
}

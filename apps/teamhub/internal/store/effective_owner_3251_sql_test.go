package store

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgtype"
)

func TestEffectiveRegistrationOwnerPrecedence3251(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name             string
		artifactOwner    pgtype.Text
		representedHuman pgtype.Text
		createdBy        string
		want             string
	}{
		{
			name:             "admin provisioned anotherme resolves artifact owner",
			artifactOwner:    pgtype.Text{String: "actor_alice", Valid: true},
			representedHuman: pgtype.Text{String: "actor_alice", Valid: true},
			createdBy:        "actor_admin",
			want:             "actor_alice",
		},
		{
			name:             "represented human fallback when artifact owner null",
			artifactOwner:    pgtype.Text{},
			representedHuman: pgtype.Text{String: "actor_alice", Valid: true},
			createdBy:        "actor_admin",
			want:             "actor_alice",
		},
		{
			name:             "normal general agent falls back to created_by_actor_id",
			artifactOwner:    pgtype.Text{},
			representedHuman: pgtype.Text{},
			createdBy:        "actor_admin",
			want:             "actor_admin",
		},
		{
			name:             "transferred general agent uses user_artifact_owner_actor_id",
			artifactOwner:    pgtype.Text{String: "actor_alice", Valid: true},
			representedHuman: pgtype.Text{},
			createdBy:        "actor_admin",
			want:             "actor_alice",
		},
		{
			name:             "valid empty artifact owner matches SQL COALESCE without falling through",
			artifactOwner:    pgtype.Text{String: "", Valid: true},
			representedHuman: pgtype.Text{String: "actor_alice", Valid: true},
			createdBy:        "actor_admin",
			want:             "",
		},
		{
			name:             "valid empty represented human matches SQL COALESCE without falling through",
			artifactOwner:    pgtype.Text{},
			representedHuman: pgtype.Text{String: "", Valid: true},
			createdBy:        "actor_admin",
			want:             "",
		},
		{
			name:             "whitespace artifact owner matches SQL COALESCE verbatim",
			artifactOwner:    pgtype.Text{String: "   ", Valid: true},
			representedHuman: pgtype.Text{String: "actor_alice", Valid: true},
			createdBy:        "actor_admin",
			want:             "   ",
		},
		{
			name:             "whitespace represented human matches SQL COALESCE verbatim",
			artifactOwner:    pgtype.Text{},
			representedHuman: pgtype.Text{String: " \t ", Valid: true},
			createdBy:        "actor_admin",
			want:             " \t ",
		},
		{
			name:             "invalid non-empty text treated as NULL and falls through",
			artifactOwner:    pgtype.Text{String: "ignored_when_null", Valid: false},
			representedHuman: pgtype.Text{String: "also_ignored", Valid: false},
			createdBy:        "actor_admin",
			want:             "actor_admin",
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

func TestResidual7SurfacesAndSiblingEffectiveOwnerSQLInvariants3251(t *testing.T) {
	t.Parallel()

	const regExpr = "COALESCE(registration.user_artifact_owner_actor_id, registration.represented_human_actor_id, registration.created_by_actor_id)"

	surfaceQueries := map[string]struct {
		sql    string
		want   []string
		forbid []string
	}{
		"AuthorizeAgentSkillBinding": {
			sql: authorizeAgentSkillBinding,
			want: []string{
				regExpr + "=caller.id",
				"registration.agent_type='general' AND registration.visibility_scope='workspace'",
			},
			forbid: []string{"registration.created_by_actor_id=caller.id"},
		},
		"AuthorizeAgentSkillBindingWrite": {
			sql:    authorizeAgentSkillBindingWrite,
			want:   []string{regExpr + "=caller.id"},
			forbid: []string{"registration.created_by_actor_id=caller.id"},
		},
		"AuthorizeAgentSkillBindingRuntimeWrite": {
			sql: authorizeAgentSkillBindingRuntimeWrite,
			want: []string{
				regExpr + "::text AS caller_actor_id",
				"sponsor.id=" + regExpr,
			},
			forbid: []string{
				"registration.created_by_actor_id AS caller_actor_id",
				"sponsor.id=registration.created_by_actor_id",
			},
		},
		"AuthorizeAgentMCPServerRead": {
			sql: authorizeAgentMCPServerRead,
			want: []string{
				regExpr + " = caller.id",
				"registration.agent_type = 'general' AND registration.visibility_scope = 'workspace'",
			},
			forbid: []string{"registration.created_by_actor_id = caller.id"},
		},
		"AuthorizeAgentMCPServerWrite": {
			sql:    authorizeAgentMCPServerWrite,
			want:   []string{regExpr + " = caller.id"},
			forbid: []string{"registration.created_by_actor_id = caller.id"},
		},
		"GetRuntimeInteractionAuthority": {
			sql:    getRuntimeInteractionAuthority,
			want:   []string{regExpr + "::text AS sponsor_actor_id"},
			forbid: []string{"SELECT registration.created_by_actor_id"},
		},
		"ListBrowserTakeoverRuns": {
			sql:    listBrowserTakeoverRuns,
			want:   []string{regExpr + "=owner.id"},
			forbid: []string{"registration.created_by_actor_id=owner.id"},
		},
		"GetBrowserTakeoverAlertRoom": {
			sql:    getBrowserTakeoverAlertRoom,
			want:   []string{regExpr + "::text AS owner_actor_id"},
			forbid: []string{"registration.created_by_actor_id AS owner_actor_id"},
		},
		"GetVisibleActiveAgentForDirectRoom": {
			sql:    getVisibleActiveAgentForDirectRoom,
			want:   []string{regExpr + "=$3::text"},
			forbid: []string{"registration.created_by_actor_id=$3::text"},
		},
		"ListRoomAgentContextTelemetryBaseForAccount": {
			sql:    listRoomAgentContextTelemetryBaseForAccount,
			want:   []string{"coalesce(" + regExpr + " = caller.id, false)"},
			forbid: []string{"registration.created_by_actor_id = caller.id"},
		},
		"ListTenantUsageRunsForAccount": {
			sql:    listTenantUsageRunsForAccount,
			want:   []string{regExpr + " = caller.id"},
			forbid: []string{"registration.created_by_actor_id = caller.id"},
		},
		"ListTenantUsageBucketsForAccount": {
			sql:    listTenantUsageBucketsForAccount,
			want:   []string{regExpr + " = caller.id"},
			forbid: []string{"registration.created_by_actor_id = caller.id"},
		},
		"ListTenantUsageDailyBucketsFromRunsForAccount": {
			sql:    listTenantUsageDailyBucketsFromRunsForAccount,
			want:   []string{regExpr + " = caller.id"},
			forbid: []string{"registration.created_by_actor_id = caller.id"},
		},
		"ListTenantUsageRecentRunsForAccount": {
			sql:    listTenantUsageRecentRunsForAccount,
			want:   []string{regExpr + " = caller.id"},
			forbid: []string{"registration.created_by_actor_id = caller.id"},
		},
		"ListTenantUsageFailureCodesForAccount": {
			sql:    listTenantUsageFailureCodesForAccount,
			want:   []string{regExpr + " = caller.id"},
			forbid: []string{"registration.created_by_actor_id = caller.id"},
		},
		"ListTenantUsageAgentAvgDurationForAccount": {
			sql:    listTenantUsageAgentAvgDurationForAccount,
			want:   []string{regExpr + " = caller.id"},
			forbid: []string{"registration.created_by_actor_id = caller.id"},
		},
		"ListActorsForTenantAccount": {
			sql:    listActorsForTenantAccount,
			want:   []string{regExpr + "=caller.id"},
			forbid: []string{"registration.created_by_actor_id=caller.id"},
		},
		"GetActorForTenantAccount": {
			sql:    getActorForTenantAccount,
			want:   []string{regExpr + "=caller.id"},
			forbid: []string{"registration.created_by_actor_id=caller.id"},
		},
		"GetAgentSponsor": {
			sql:    getAgentSponsor,
			want:   []string{regExpr + "::text AS sponsor_actor_id", "sponsor.id=" + regExpr},
			forbid: []string{"registration.created_by_actor_id AS sponsor_actor_id", "sponsor.id=registration.created_by_actor_id"},
		},
		"ListSponsorAgentAvatars": {
			sql:    listSponsorAgentAvatars,
			want:   []string{regExpr + "=$2::text"},
			forbid: []string{"registration.created_by_actor_id=$2::text"},
		},
		"GetSponsorAnotherMePlacement": {
			sql:    getSponsorAnotherMePlacement,
			want:   []string{"COALESCE(user_artifact_owner_actor_id, represented_human_actor_id, created_by_actor_id) = $2::text"},
			forbid: []string{"AND created_by_actor_id ="},
		},
		"ListVaultMirrorOwnerAgents": {
			sql:    listVaultMirrorOwnerAgents,
			want:   []string{"COALESCE(ar.user_artifact_owner_actor_id, ar.represented_human_actor_id, ar.created_by_actor_id) = $2::text"},
			forbid: []string{"ar.created_by_actor_id ="},
		},
		"GetRoomAgentMessageAuthority": {
			sql:    getRoomAgentMessageAuthority,
			want:   []string{regExpr + "::text AS agent_sponsor_actor_id"},
			forbid: []string{"registration.created_by_actor_id AS agent_sponsor_actor_id"},
		},
		"ListCurrentDocumentCommentAgentReferenceActorsForHuman": {
			sql:    listCurrentDocumentCommentAgentReferenceActorsForHuman,
			want:   []string{regExpr + "=access.actor_id"},
			forbid: []string{"registration.created_by_actor_id=access.actor_id"},
		},
		"AuthorizeAgentLookAroundWrite": {
			sql:    authorizeAgentLookAroundWrite,
			want:   []string{regExpr + " = caller.id"},
			forbid: []string{"registration.created_by_actor_id = caller.id"},
		},
		"CanHumanSteerRoomInbox": {
			sql:    canHumanSteerRoomInbox,
			want:   []string{"COALESCE(reg.user_artifact_owner_actor_id, reg.represented_human_actor_id, reg.created_by_actor_id) = $3::text"},
			forbid: []string{"reg.created_by_actor_id ="},
		},
		"ResolveCreationApprovalAgentSource": {
			sql:    resolveCreationApprovalAgentSource,
			want:   []string{regExpr + "::text AS created_by_actor_id"},
			forbid: []string{"registration.agent_management_id,registration.created_by_actor_id"},
		},
	}

	for name, tc := range surfaceQueries {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			for _, want := range tc.want {
				if !strings.Contains(tc.sql, want) {
					t.Fatalf("%s missing %q:\n%s", name, want, tc.sql)
				}
			}
			for _, forbid := range tc.forbid {
				if strings.Contains(tc.sql, forbid) {
					t.Fatalf("%s contains raw created_by_actor_id leak %q:\n%s", name, forbid, tc.sql)
				}
			}
		})
	}
}

func TestNoRawAgentRegistrationCreatedByOwnershipPredicatesIn3251SQLFiles(t *testing.T) {
	t.Parallel()

	rawPredRe := regexp.MustCompile(`\b(?:registration|reg|ar|cursor_registration|coordinator_reg|participant_reg)\.created_by_actor_id\s*=`)
	files := []string{
		"agent_skill.sql",
		"agent_mcp_servers.sql",
		"runtime_interaction.sql",
		"browser_takeover.sql",
		"direct_room.sql",
		"agent_runtime_state.sql",
		"identity.sql",
		"agent_available_agents.sql",
		"helpers.sql",
		"collaboration.sql",
		"vault_mirror.sql",
		"room_agent.sql",
		"room_document_comments.sql",
		"look_around.sql",
		"needs_you_inbox.sql",
		"typed_card.sql",
	}

	for _, name := range files {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			rawBytes, err := os.ReadFile(filepath.Join("queries", name))
			if err != nil {
				t.Fatalf("read queries/%s: %v", name, err)
			}
			for lineNum, line := range strings.Split(string(rawBytes), "\n") {
				trimmed := strings.TrimSpace(line)
				if strings.HasPrefix(trimmed, "--") {
					continue
				}
				if rawPredRe.MatchString(trimmed) && !strings.Contains(trimmed, "COALESCE(") {
					t.Fatalf("queries/%s:%d contains raw agent_registrations.created_by_actor_id equality outside COALESCE: %s", name, lineNum+1, trimmed)
				}
			}
		})
	}
}

package teambot

import (
	"bytes"
	"context"
	"os"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/policy"
)

func TestPublicChannelGuardPostgres1491(t *testing.T) {
	t.Parallel()
	dbURL := os.Getenv("TEST_DATABASE_URL")
	if dbURL == "" {
		t.Skip("TEST_DATABASE_URL is not set")
	}
	ctx := t.Context()
	pool, err := pgxpool.New(ctx, dbURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	admin := caller(newID("admin"), RoleAdmin)
	member := caller(newID("member"), RoleMember)
	admin.TenantID = newID("tenant")
	member.TenantID = admin.TenantID
	if _, err := pool.Exec(ctx, `INSERT INTO accounts(id,email,password_hash) VALUES ($1,$2,'hash'), ($3,$4,'hash')`,
		admin.AccountID, admin.Email, member.AccountID, member.Email); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if _, err := pool.Exec(context.Background(), `DELETE FROM accounts WHERE id IN ($1,$2)`, admin.AccountID, member.AccountID); err != nil {
			t.Error(err)
		}
	})
	keys, err := NewMemberKeyDeriver(bytes.Repeat([]byte{0x42}, 32))
	if err != nil {
		t.Fatal(err)
	}
	repo := NewPostgresRepository(pool)
	svc, err := NewService(ServiceOptions{
		Repo: repo,
		Keys: keys,
		OrgRegexProvider: func(context.Context, string, string) []policy.RegexRule {
			return []policy.RegexRule{{ID: "project", Pattern: `operation\s+black\s+bird`, Category: "SECRET"}}
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	bot, err := svc.PublishBot(ctx, admin, PublishBotInput{
		Slug:               "guard-test",
		DisplayName:        "Guard test",
		VisibilityScope:    VisibilityOrganization,
		SharedInstructions: "Use public information.",
		LeakGuardMode:      LeakGuardStrictBlock,
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if _, err := pool.Exec(context.Background(), `DELETE FROM team_bots WHERE id=$1 AND tenant_id=$2`, bot.ID, admin.TenantID); err != nil {
			t.Error(err)
		}
	})
	if _, err := svc.SendPrivateMessage(ctx, member, bot.ID, privateProject); err != nil {
		t.Fatal(err)
	}
	cases := []string{mixedPEM, mixedDLP}
	for _, gap := range []string{"\u034f", "&#847;", "\ufe0f", "&#xfe0f;", "\u0301", "\u3164", "\u1160", "\u2800", "&#" + strings.Repeat("0", 60) + "8203;"} {
		cases = append(cases, strings.ReplaceAll(privateProject, "e", "e"+gap))
	}
	cases = append(cases, strings.ReplaceAll(privateProject, "p", "\uff50"), strings.ReplaceAll(privateProject, "p", "&#112;"))
	for _, mode := range []string{LeakGuardStrictBlock, LeakGuardRedactAndAudit} {
		if mode != bot.LeakGuardMode {
			if _, err := svc.UpdateBot(ctx, admin, bot.ID, UpdateBotInput{LeakGuardMode: &mode}); err != nil {
				t.Fatal(err)
			}
		}
		for i, body := range cases {
			res, err := svc.CheckPublicChannelMessage(ctx, admin, bot.ID, CheckPublicChannelInput{RoomID: "test-room", CandidateBody: body})
			if err != nil {
				t.Fatalf("%s case %d: %v", mode, i, err)
			}
			if mode == LeakGuardStrictBlock && (res.Allowed || res.Action != LeakActionBlocked || res.SanitizedBody != "") ||
				mode == LeakGuardRedactAndAudit && (!res.Allowed || res.Action != LeakActionRedacted || res.SanitizedBody != redactedPlaceholder) {
				t.Fatalf("%s case %d: %+v", mode, i, res)
			}
		}
	}
	events, err := repo.ListLeakAudits(ctx, admin.TenantID, bot.ID)
	if err != nil || len(events) != 2*len(cases) {
		t.Fatalf("expected %d audit events, got %d: %v", 2*len(cases), len(events), err)
	}
	t.Logf("verified %d blocked and %d redacted messages, %d audit rows", len(cases), len(cases), len(events))
}

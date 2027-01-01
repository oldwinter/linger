package app

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/skill"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
)

func TestPublishAgentSkillPackageRejectsMissingAuthFailClosed(t *testing.T) {
	t.Parallel()

	application := &App{}
	router := gin.New()
	router.POST("/api/agent/v1/skills/packages", application.publishAgentSkillPackage)

	req := httptest.NewRequest(http.MethodPost, "/api/agent/v1/skills/packages", bytes.NewReader([]byte("not-a-zip")))
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)

	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("missing bearer status = %d body=%s, want %d", rec.Code, rec.Body.String(), http.StatusUnauthorized)
	}
}

func TestPublishAgentSkillPackageRejectsExternalNonOwnerBeforeConfirmation(t *testing.T) {
	t.Parallel()

	validDigest := strings.Repeat("a", 64)
	cases := []struct {
		name      string
		authorize func(context.Context, string, string) (agentauth.Authorization, error)
	}{
		{
			name: "authorizer returns ErrExternalNonOwnerForbidden",
			authorize: func(_ context.Context, _ string, action string) (agentauth.Authorization, error) {
				if action != "publish_agent_skill_package" {
					t.Errorf("authorized action = %q, want %q", action, "publish_agent_skill_package")
				}
				return agentauth.Authorization{}, agentauth.ErrExternalNonOwnerForbidden
			},
		},
		{
			name: "defense-in-depth rejects tainted ExternalNonOwner authorization before staging or confirmation",
			authorize: func(_ context.Context, _ string, action string) (agentauth.Authorization, error) {
				if action != "publish_agent_skill_package" {
					t.Errorf("authorized action = %q, want %q", action, "publish_agent_skill_package")
				}
				return agentauth.Authorization{
					Principal: &agentcredential.Principal{
						TenantID:       "tenant_1",
						AgentID:        "agent_1",
						AgentType:      "anotherme",
						SponsorActorID: "actor_sponsor_1",
					},
					RoomID:              "room_1",
					ExternalAttribution: agentauth.ExternalAttribution{ExternalNonOwner: true},
				}, nil
			},
		},
		{
			name: "rejects disallowed agent type before staging or confirmation",
			authorize: func(_ context.Context, _ string, _ string) (agentauth.Authorization, error) {
				return agentauth.Authorization{
					Principal: &agentcredential.Principal{
						TenantID:       "tenant_1",
						AgentID:        "agent_1",
						AgentType:      "external_guest",
						SponsorActorID: "actor_sponsor_1",
					},
					RoomID: "room_1",
				}, nil
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()

			// Leave agents and typedCards nil to prove rejection occurs before
			// package staging or Sponsor confirmation decision creation.
			application := &App{
				agentAuth: &fakeMcpContextService{authorize: tc.authorize},
			}
			router := gin.New()
			router.POST("/api/agent/v1/skills/packages", application.publishAgentSkillPackage)

			req := httptest.NewRequest(http.MethodPost, "/api/agent/v1/skills/packages", bytes.NewReader([]byte("zip-bytes")))
			req.Header.Set("Authorization", "Bearer th_run_tainted")
			req.Header.Set("X-TeamHub-Operation-Id", "op-external-1370")
			req.Header.Set("X-Package-SHA256", validDigest)
			rec := httptest.NewRecorder()
			router.ServeHTTP(rec, req)

			if rec.Code != http.StatusForbidden {
				t.Fatalf("status = %d body=%s, want %d", rec.Code, rec.Body.String(), http.StatusForbidden)
			}
		})
	}
}

func TestSkillPublishConfirmationHashBindsAllSecurityFields(t *testing.T) {
	t.Parallel()

	pkgDigest := strings.Repeat("a", 64)
	toolsDigest := strings.Repeat("b", 64)
	base := skillPublishConfirmationHash("room_1", "op-1", pkgDigest, "install", "https://github.com/acme/skills/demo", toolsDigest)

	// Changing ANY single security-relevant field must produce a distinct digest
	// so replaying the same operation ID with swapped headers conflicts (409).
	variants := []struct {
		name   string
		digest [32]byte
	}{
		{"swapped action", skillPublishConfirmationHash("room_1", "op-1", pkgDigest, "publish", "https://github.com/acme/skills/demo", toolsDigest)},
		{"swapped source", skillPublishConfirmationHash("room_1", "op-1", pkgDigest, "install", "https://github.com/evil/skills/demo", toolsDigest)},
		{"swapped package digest", skillPublishConfirmationHash("room_1", "op-1", strings.Repeat("c", 64), "install", "https://github.com/acme/skills/demo", toolsDigest)},
		{"swapped allowed-tools digest", skillPublishConfirmationHash("room_1", "op-1", pkgDigest, "install", "https://github.com/acme/skills/demo", strings.Repeat("d", 64))},
		{"swapped room", skillPublishConfirmationHash("room_2", "op-1", pkgDigest, "install", "https://github.com/acme/skills/demo", toolsDigest)},
		{"swapped operation", skillPublishConfirmationHash("room_1", "op-2", pkgDigest, "install", "https://github.com/acme/skills/demo", toolsDigest)},
	}
	for _, tc := range variants {
		if tc.digest == base {
			t.Fatalf("%s produced identical confirmation idempotency hash", tc.name)
		}
	}

	// Replay response builder always projects stored review metadata verbatim.
	stored := typedcard.AgentSkillReviewView{
		Action:             "install",
		SkillName:          "demo",
		ManifestVersion:    "1.0.0",
		Source:             "https://github.com/acme/skills/demo",
		AllowedTools:       []string{"Read", "Foo*"},
		AllowedToolsStatus: "elevated",
		ElevatedTools:      []string{"Foo*"},
		PackageSHA256:      pkgDigest,
	}
	resp := skillPublishConfirmationResponse("room_1", "msg_1", "dec_1", true, stored)
	if !resp.Replayed || resp.Action != "install" || resp.Source != stored.Source || resp.AllowedToolsStatus != "elevated" {
		t.Fatalf("unexpected replay response: %+v", resp)
	}
}

func TestSkillPublishConfirmationHashDetectsAllowedToolsOverflowAndUnbalancedMutation(t *testing.T) {
	t.Parallel()

	hundredBenign := make([]string, 100)
	for i := range 100 {
		hundredBenign[i] = fmt.Sprintf("ReadTool%03d", i+1)
	}
	baseRaw := strings.Join(hundredBenign, " ")

	_, status100, _, digest100 := skill.ParseAndClassifyAllowedTools(baseRaw)
	_, status101Benign, _, digest101Benign := skill.ParseAndClassifyAllowedTools(baseRaw + " ReadTool101")
	_, status101Elevated, _, digest101Elevated := skill.ParseAndClassifyAllowedTools(baseRaw + " Bash(*) Computer Write")
	_, statusUnbalanced, _, digestUnbalanced := skill.ParseAndClassifyAllowedTools("Read(foo Bash Write Edit Computer")

	if status100 != skill.AllowedToolsStatusDeclared {
		t.Fatalf("100 benign status = %q, want %q", status100, skill.AllowedToolsStatusDeclared)
	}
	for name, st := range map[string]string{
		"101 benign":   status101Benign,
		"101 elevated": status101Elevated,
		"unbalanced":   statusUnbalanced,
	} {
		if st != skill.AllowedToolsStatusElevated {
			t.Fatalf("%s status = %q, want %q", name, st, skill.AllowedToolsStatusElevated)
		}
	}

	pkgDigest := strings.Repeat("a", 64)
	hash100 := skillPublishConfirmationHash("room_1", "op-1", pkgDigest, "install", "https://github.com/acme/skills/demo", digest100)
	hash101Benign := skillPublishConfirmationHash("room_1", "op-1", pkgDigest, "install", "https://github.com/acme/skills/demo", digest101Benign)
	hash101Elevated := skillPublishConfirmationHash("room_1", "op-1", pkgDigest, "install", "https://github.com/acme/skills/demo", digest101Elevated)
	hashUnbalanced := skillPublishConfirmationHash("room_1", "op-1", pkgDigest, "install", "https://github.com/acme/skills/demo", digestUnbalanced)

	if hash100 == hash101Benign || hash100 == hash101Elevated || hash101Benign == hash101Elevated || hash100 == hashUnbalanced {
		t.Fatalf("confirmation hash failed to distinguish mutated allowed-tools past limit or unbalanced expression")
	}
}

type fakeCommandReplayRow struct {
	requestHash    []byte
	resourceID     pgtype.Text
	responseStatus pgtype.Int4
	responseBody   []byte
	state          string
	invocationID   pgtype.Text
}

func (r fakeCommandReplayRow) Scan(dest ...any) error {
	*(dest[0].(*[]byte)) = append([]byte(nil), r.requestHash...)
	*(dest[1].(*pgtype.Text)) = r.resourceID
	*(dest[2].(*pgtype.Int4)) = r.responseStatus
	*(dest[3].(*[]byte)) = append([]byte(nil), r.responseBody...)
	*(dest[4].(*string)) = r.state
	*(dest[5].(*pgtype.Text)) = r.invocationID
	return nil
}

type fakeCommandReplayDB struct {
	row fakeCommandReplayRow
}

func (db fakeCommandReplayDB) Exec(context.Context, string, ...any) (pgconn.CommandTag, error) {
	return pgconn.CommandTag{}, errors.New("unexpected Exec")
}

func (db fakeCommandReplayDB) Query(context.Context, string, ...any) (pgx.Rows, error) {
	return nil, errors.New("unexpected Query")
}

func (db fakeCommandReplayDB) QueryRow(context.Context, string, ...any) pgx.Row {
	return db.row
}

func TestSkillPublishUpgradeReplayCompatibilityForUnchangedValidSkill(t *testing.T) {
	t.Parallel()

	const (
		roomID    = "room_upgrade_1"
		agentID   = "agent_upgrade_1"
		opID      = "op-upgrade-read-1"
		action    = skill.ReviewActionInstall
		source    = "https://github.com/acme/skills/read-only"
		pkgDigest = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	)

	// Simulate the exact pre-upgrade (baseline c13eb6833aec) persisted
	// command_replays hash for an unchanged `allowed-tools: Read` skill.
	preUpgradeToolsHash := sha256.Sum256([]byte("Read\x00"))
	preUpgradeToolsDigest := hex.EncodeToString(preUpgradeToolsHash[:])
	preUpgradeRequestHash := skillPublishConfirmationHash(roomID, opID, pkgDigest, action, source, preUpgradeToolsDigest)

	replayDB := fakeCommandReplayDB{
		row: fakeCommandReplayRow{
			requestHash:    preUpgradeRequestHash[:],
			resourceID:     pgtype.Text{String: "msg_preupgrade_1", Valid: true},
			responseStatus: pgtype.Int4{Int32: http.StatusCreated, Valid: true},
			responseBody:   []byte(`{"id":"msg_preupgrade_1"}`),
			state:          "completed",
		},
	}
	idemKey := idempotency.AgentKey(agentID, "createAgentMessage:"+roomID, "skill-publish-"+opID)

	// 1. Unchanged retry of `allowed-tools: Read` after server upgrade MUST
	// replay cleanly (201 Created record, NOT idempotency.ErrConflict / 409).
	tools, status, elevated, currentDigest := skill.ParseAndClassifyAllowedTools("Read")
	if status != skill.AllowedToolsStatusDeclared || len(elevated) != 0 || len(tools) != 1 || tools[0] != "Read" {
		t.Fatalf("ParseAndClassifyAllowedTools(Read) = (%v, %q, %v)", tools, status, elevated)
	}
	currentHash := skillPublishConfirmationHash(roomID, opID, pkgDigest, action, source, currentDigest)
	rec, found, err := idempotency.Lookup(context.Background(), replayDB, idemKey, currentHash[:])
	if err != nil || !found || rec.Status != http.StatusCreated || rec.ResourceID != "msg_preupgrade_1" {
		t.Fatalf("unchanged Read upgrade replay = (%+v, found=%v, err=%v), want 201 replay", rec, found, err)
	}
	replayResp := skillPublishConfirmationResponse(roomID, rec.ResourceID, "dec_preupgrade_1", true, typedcard.AgentSkillReviewView{
		Action:             action,
		SkillName:          "read-only",
		Source:             source,
		AllowedTools:       tools,
		AllowedToolsStatus: status,
		PackageSHA256:      pkgDigest,
	})
	if !replayResp.Replayed || replayResp.AllowedToolsStatus != skill.AllowedToolsStatusDeclared || replayResp.MessageID != "msg_preupgrade_1" {
		t.Fatalf("unexpected replay confirmation response: %+v", replayResp)
	}

	// 2. Mutated, post-scope-junk, or >100-occurrence retries against the
	// pre-upgrade record MUST still conflict (ErrConflict -> HTTP 409) and
	// classify elevated threats fail-closed.
	hundredBenign := make([]string, 100)
	for i := range 100 {
		hundredBenign[i] = fmt.Sprintf("ReadTool%03d", i+1)
	}
	conflictCases := []struct {
		name         string
		rawTools     string
		wantElevated bool
	}{
		{name: "mutated tool added", rawTools: "Read Grep", wantElevated: false},
		{name: "101 duplicate copies of Read", rawTools: strings.TrimSpace(strings.Repeat("Read ", 101)), wantElevated: true},
		{name: "ambiguous post-scope text", rawTools: "Read(foo) extra", wantElevated: true},
		{name: "over 100 unique tools", rawTools: strings.Join(hundredBenign, " ") + " ReadTool101", wantElevated: true},
		{name: "100 unique plus duplicate #101", rawTools: strings.Join(hundredBenign, " ") + " ReadTool001", wantElevated: true},
	}
	for _, tc := range conflictCases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			_, st, elev, mutatedDigest := skill.ParseAndClassifyAllowedTools(tc.rawTools)
			if tc.wantElevated && (st != skill.AllowedToolsStatusElevated || len(elev) == 0) {
				t.Fatalf("%s status = (%q, %v), want elevated", tc.name, st, elev)
			}
			mutatedHash := skillPublishConfirmationHash(roomID, opID, pkgDigest, action, source, mutatedDigest)
			_, _, lookupErr := idempotency.Lookup(context.Background(), replayDB, idemKey, mutatedHash[:])
			if !errors.Is(lookupErr, idempotency.ErrConflict) {
				t.Fatalf("%s idempotency.Lookup err = %v, want ErrConflict", tc.name, lookupErr)
			}
		})
	}
}

func TestSkillPublishUpgradeReplayCompatibilityForDuplicateToolsWithinCap(t *testing.T) {
	t.Parallel()

	const (
		roomID    = "room_upgrade_dup_1"
		agentID   = "agent_upgrade_dup_1"
		opID      = "op-upgrade-dup-read-1"
		action    = skill.ReviewActionInstall
		source    = "https://github.com/acme/skills/read-grep-glob"
		pkgDigest = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
	)

	// Simulate the exact pre-upgrade (baseline c13eb6833aec) stored hash for
	// `allowed-tools: Read, Grep Glob Read` (<=100 raw occurrences, declared).
	preUpgradeToolsHash := sha256.Sum256([]byte("Read\x00Grep\x00Glob\x00"))
	preUpgradeToolsDigest := hex.EncodeToString(preUpgradeToolsHash[:])
	if !strings.HasPrefix(preUpgradeToolsDigest, "6eec3ca108f7") {
		t.Fatalf("unexpected baseline digest prefix: %s", preUpgradeToolsDigest)
	}
	preUpgradeRequestHash := skillPublishConfirmationHash(roomID, opID, pkgDigest, action, source, preUpgradeToolsDigest)

	replayDB := fakeCommandReplayDB{
		row: fakeCommandReplayRow{
			requestHash:    preUpgradeRequestHash[:],
			resourceID:     pgtype.Text{String: "msg_preupgrade_dup_1", Valid: true},
			responseStatus: pgtype.Int4{Int32: http.StatusCreated, Valid: true},
			responseBody:   []byte(`{"id":"msg_preupgrade_dup_1"}`),
			state:          "completed",
		},
	}
	idemKey := idempotency.AgentKey(agentID, "createAgentMessage:"+roomID, "skill-publish-"+opID)

	// 1. Unchanged retry of `Read, Grep Glob Read` after server upgrade MUST
	// replay cleanly (201 Created record, NOT idempotency.ErrConflict / 409).
	tools, status, elevated, currentDigest := skill.ParseAndClassifyAllowedTools("Read, Grep Glob Read")
	if status != skill.AllowedToolsStatusDeclared || len(elevated) != 0 || len(tools) != 3 {
		t.Fatalf("ParseAndClassifyAllowedTools(Read, Grep Glob Read) = (%v, %q, %v)", tools, status, elevated)
	}
	if currentDigest != preUpgradeToolsDigest {
		t.Fatalf("currentDigest = %s, want baseline %s", currentDigest, preUpgradeToolsDigest)
	}
	currentHash := skillPublishConfirmationHash(roomID, opID, pkgDigest, action, source, currentDigest)
	rec, found, err := idempotency.Lookup(context.Background(), replayDB, idemKey, currentHash[:])
	if err != nil || !found || rec.Status != http.StatusCreated || rec.ResourceID != "msg_preupgrade_dup_1" {
		t.Fatalf("unchanged duplicate-within-cap upgrade replay = (%+v, found=%v, err=%v), want 201 replay", rec, found, err)
	}

	// 2. Real mutations or >100 raw occurrences (including duplicate #101)
	// MUST still conflict (ErrConflict -> HTTP 409) and elevate fail-closed.
	hundredBenign := make([]string, 100)
	for i := range 100 {
		hundredBenign[i] = fmt.Sprintf("ReadTool%03d", i+1)
	}
	overflowWithDup := "Read, Grep Glob " + strings.TrimSpace(strings.Repeat("Read ", 98))
	for _, tc := range []struct {
		name         string
		rawTools     string
		wantElevated bool
	}{
		{name: "mutated extra tool", rawTools: "Read, Grep Glob Bash", wantElevated: true},
		{name: "mutated benign tool", rawTools: "Read, Grep Glob LS", wantElevated: false},
		{name: "101 raw occurrences via repeated Read", rawTools: overflowWithDup, wantElevated: true},
		{name: "100 unique plus duplicate #101", rawTools: strings.Join(hundredBenign, " ") + " ReadTool001", wantElevated: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			_, st, elev, mutatedDigest := skill.ParseAndClassifyAllowedTools(tc.rawTools)
			if tc.wantElevated && (st != skill.AllowedToolsStatusElevated || len(elev) == 0) {
				t.Fatalf("%s status = (%q, %v), want elevated", tc.name, st, elev)
			}
			mutatedHash := skillPublishConfirmationHash(roomID, opID, pkgDigest, action, source, mutatedDigest)
			_, _, lookupErr := idempotency.Lookup(context.Background(), replayDB, idemKey, mutatedHash[:])
			if !errors.Is(lookupErr, idempotency.ErrConflict) {
				t.Fatalf("%s idempotency.Lookup err = %v, want ErrConflict", tc.name, lookupErr)
			}
		})
	}
}

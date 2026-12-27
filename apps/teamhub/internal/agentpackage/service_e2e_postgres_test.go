package agentpackage

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/url"
	"os"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentregistry"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/mcpserver"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/platform/migrations"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/skill"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type spyAgentManagement struct {
	mu       sync.Mutex
	notified []string
}

func (s *spyAgentManagement) NotifyAgentRegistrationChanged(_ context.Context, agentID string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.notified = append(s.notified, agentID)
	return nil
}

func (s *spyAgentManagement) snapshot() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return slices.Clone(s.notified)
}

func setupIsolatedMigratedPool(t *testing.T) *pgxpool.Pool {
	t.Helper()
	controlURL := strings.TrimSpace(os.Getenv("TEST_DATABASE_URL"))
	if controlURL == "" {
		t.Skip("TEST_DATABASE_URL not set; run via ./scripts/with-test-database.sh to execute real Postgres E2E")
	}

	ctx := t.Context()
	controlPool, err := pgxpool.New(ctx, controlURL)
	if err != nil {
		t.Fatalf("connect control db: %v", err)
	}
	t.Cleanup(controlPool.Close)

	var randBuf [6]byte
	if _, err := rand.Read(randBuf[:]); err != nil {
		t.Fatalf("rand db suffix: %v", err)
	}
	dbName := "agentpkg_e2e_" + hex.EncodeToString(randBuf[:])
	if _, err := controlPool.Exec(ctx, "CREATE DATABASE "+pgx.Identifier{dbName}.Sanitize()); err != nil {
		t.Fatalf("create test db %s: %v", dbName, err)
	}
	t.Cleanup(func() {
		dropCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		_, _ = controlPool.Exec(dropCtx, "DROP DATABASE IF EXISTS "+pgx.Identifier{dbName}.Sanitize()+" WITH (FORCE)")
	})

	parsed, err := url.Parse(controlURL)
	if err != nil {
		t.Fatalf("parse TEST_DATABASE_URL: %v", err)
	}
	parsed.Path = "/" + dbName
	testDBURL := parsed.String()

	if err := migrations.Up(ctx, testDBURL); err != nil {
		t.Fatalf("migrations.Up(%s): %v", dbName, err)
	}

	pool, err := pgxpool.New(ctx, testDBURL)
	if err != nil {
		t.Fatalf("connect isolated test db: %v", err)
	}
	t.Cleanup(pool.Close)
	return pool
}

func TestExportImportCrossTenantCleanEnvironmentPostgresE2E(t *testing.T) {
	t.Parallel()
	pool := setupIsolatedMigratedPool(t)
	ctx := t.Context()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))

	artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 64<<20)
	if err != nil {
		t.Fatalf("artifactstore.NewLocalStore: %v", err)
	}
	box, err := secretbox.New(base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{0x42}, 32)))
	if err != nil {
		t.Fatalf("secretbox.New: %v", err)
	}
	mgmtSpy := &spyAgentManagement{}
	runtimeState := agentruntimestate.New(pool)
	cards := typedcard.New(pool)
	collab := collaboration.New(pool, artifacts, nil, cards, []byte("test-signing-key-32-bytes-long!!"), logger)
	agentsSvc := agentregistry.New(pool, artifacts, collab, mgmtSpy, logger)
	mcpSvc := mcpserver.New(pool, box, nil, logger)
	pkgSvc := NewService(pool, artifacts, agentsSvc, runtimeState, collab, mcpSvc, logger)
	queries := store.New(pool)

	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, execErr := pool.Exec(ctx, sql, args...); execErr != nil {
			t.Fatalf("SQL failed: %v\n%s", execErr, sql)
		}
	}

	// =========================================================================
	// 1. Seed Source Tenant (ten_src) & Brand-New 0-Agent Target Tenant (ten_dst)
	// =========================================================================
	srcTenant := "ten_src_e2e"
	srcAccount := "acc_src_e2e"
	srcHuman := "actor_src_human"
	srcComputer := "comp_src_mac"
	srcGrant := "grant_src_ws"

	dstTenant := "ten_dst_e2e"
	dstAccount := "acc_dst_e2e"
	dstHuman := "actor_dst_human"
	dstComputer := "comp_dst_new_mac"
	dstGrant := "grant_dst_ws"

	mustExec(`INSERT INTO accounts (id, email, password_hash, profile_bio, profile_organization) VALUES
		($1, 'src@example.com', 'hash_src', 'Building distributed agent systems', 'SimplexAI Labs'),
		($2, 'dst@example.com', 'hash_dst', '', '')`, srcAccount, dstAccount)
	mustExec(`INSERT INTO actors (id, tenant_id, kind, display_name, account_id) VALUES
		($1, $2, 'human', 'Alex Source', $3),
		($4, $5, 'human', 'Fresh User', $6)`, srcHuman, srcTenant, srcAccount, dstHuman, dstTenant, dstAccount)

	// Source computer runs Claude (claude-sonnet-4-5).
	mustExec(`
		INSERT INTO local_computers(computer_id, display_name, status, owner_tenant_id, owner_actor_id, runtime_inventory, workspace_grants, runtime_diagnostics, last_seen_at)
		VALUES($1, 'Old MacBook Pro', 'online', $2, $3, '["claude"]',
			jsonb_build_array(jsonb_build_object('grant_id', $4::text, 'tenant_id', $2::text, 'scope', 'owner', 'label', 'Source WS', 'mode', 'workspace-write')),
			jsonb_build_array(
				jsonb_build_object('type', 'claude', 'status', 'ready', 'protocol', 'stream-json', 'checked_at', to_jsonb(now()),
					'models', jsonb_build_array(jsonb_build_object('id', 'claude-sonnet-4-5', 'label', 'Claude Sonnet 4.5', 'allowed_reasoning_effort', jsonb_build_array('medium', 'high'), 'default_reasoning_effort', 'high')))),
			now())`, srcComputer, srcTenant, srcHuman, srcGrant)

	// Target clean computer runs ONLY Codex (openai/gpt-5.4) — different harness & model!
	mustExec(`
		INSERT INTO local_computers(computer_id, display_name, status, owner_tenant_id, owner_actor_id, runtime_inventory, workspace_grants, runtime_diagnostics, last_seen_at)
		VALUES($1, 'New Mac Studio', 'online', $2, $3, '["codex"]',
			jsonb_build_array(jsonb_build_object('grant_id', $4::text, 'tenant_id', $2::text, 'scope', 'owner', 'label', 'Target WS', 'mode', 'workspace-write')),
			jsonb_build_array(
				jsonb_build_object('type', 'codex', 'status', 'ready', 'protocol', 'app-server', 'checked_at', to_jsonb(now()),
					'models', jsonb_build_array(jsonb_build_object('id', 'openai/gpt-5.4', 'label', 'GPT-5.4', 'allowed_reasoning_effort', jsonb_build_array('medium', 'high'), 'default_reasoning_effort', 'high'))),
				jsonb_build_object('type', 'claude', 'status', 'not_installed', 'protocol', 'stream-json', 'checked_at', to_jsonb(now()))),
			now())`, dstComputer, dstTenant, dstHuman, dstGrant)

	// =========================================================================
	// 2. Construct Rich Source Agents (Another Me + General Agent) & Assets
	// =========================================================================
	// 2a. Instantiate source Another Me via EnsureAnotherMe.
	txAM, err := pool.Begin(ctx)
	if err != nil {
		t.Fatalf("begin tx for source Another Me: %v", err)
	}
	if err := agentsSvc.EnsureAnotherMe(ctx, txAM, agentruntimestate.LocalComputer{
		ComputerID: srcComputer,
		Owner:      agentruntimestate.LocalComputerOwner{TenantID: srcTenant, OwnerActorID: srcHuman},
	}); err != nil {
		_ = txAM.Rollback(ctx)
		t.Fatalf("EnsureAnotherMe source: %v", err)
	}
	if err := txAM.Commit(ctx); err != nil {
		t.Fatalf("commit source Another Me: %v", err)
	}

	var srcAnotherMeActorID, srcAnotherMeMgmtID string
	if err := pool.QueryRow(ctx, `SELECT actor_id, agent_management_id FROM agent_registrations WHERE tenant_id = $1 AND agent_type = 'anotherme'`, srcTenant).Scan(&srcAnotherMeActorID, &srcAnotherMeMgmtID); err != nil {
		t.Fatalf("lookup source Another Me: %v", err)
	}
	mustExec(`UPDATE agent_registrations SET instructions = $2 WHERE actor_id = $1`,
		srcAnotherMeActorID, "# Another Me\n\nRepresent Alex concisely with engineering precision.")
	mustExec(`INSERT INTO agent_memories (agent_id, revision, document) VALUES ($1, 1, $2::jsonb)
		ON CONFLICT (agent_id) DO UPDATE SET document = EXCLUDED.document`,
		srcAnotherMeMgmtID, `{"summary":"Alex prefers crisp bullet summaries.","memory":"# Another Me Memory\nPrefers crisp bullet summaries.","sessions":{}}`)

	// 2b. Create rich General Agent ("Release Engineer") with false-positive-prone benign SOUL text.
	benignSoul := strings.Join([]string{
		"# Release Engineer",
		"",
		"Track commit a3f9c2e8b1d4567890abcdef1234567890abcdef and baseline sha256: e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855.",
		"Reference board: https://jira.example.com/issues?project_key=LINGER_MIGRATION_2026_CORE",
		`api_key: "read from macOS Keychain"`,
		`password: "never commit to git"`,
	}, "\n")
	desc := "Manages releases and QA sign-off."
	vis := httpapi.AgentVisibilityScopeWorkspace
	agentTypeGen := httpapi.CreatableAgentTypeGeneral
	srcRuntimeCfg, err := buildValidatedRuntimeConfig(srcComputer, srcGrant, "claude", "claude-sonnet-4-5", "high")
	if err != nil {
		t.Fatalf("buildValidatedRuntimeConfig: %v", err)
	}
	regRes, err := agentsSvc.ExecuteTenantAgentRegistration(ctx, srcAccount, srcTenant, httpapi.TenantAgentCreateRequest{
		Name:            "Release Engineer",
		Description:     &desc,
		Instructions:    benignSoul,
		AgentType:       &agentTypeGen,
		VisibilityScope: &vis,
		Runtime:         agentregistry.AgentRuntimeCreateConfig(srcRuntimeCfg),
	}, "")
	if err != nil {
		t.Fatalf("create source Release Engineer: %v", err)
	}
	var srcGenAgent httpapi.TenantAgent
	if err := json.Unmarshal(regRes.Body, &srcGenAgent); err != nil {
		t.Fatalf("unmarshal source General Agent: %v", err)
	}
	srcGenActorID := srcGenAgent.Actor.Id
	var srcGenMgmtID string
	if err := pool.QueryRow(ctx, `SELECT agent_management_id FROM agent_registrations WHERE actor_id = $1`, srcGenActorID).Scan(&srcGenMgmtID); err != nil {
		t.Fatalf("lookup source General Agent mgmt id: %v", err)
	}

	// Custom PNG avatar on Release Engineer.
	avatarDataURL := "data:image/png;base64," + base64.StdEncoding.EncodeToString(minimalValidPNG)
	normalizedAvatar, _, err := agentregistry.NormalizeUploadedAgentAvatarImage(avatarDataURL)
	if err != nil {
		t.Fatalf("NormalizeUploadedAgentAvatarImage: %v", err)
	}
	if err := queries.UpsertAgentAvatarImage(ctx, store.UpsertAgentAvatarImageParams{
		ActorID:     srcGenActorID,
		TenantID:    srcTenant,
		AvatarImage: normalizedAvatar,
	}); err != nil {
		t.Fatalf("UpsertAgentAvatarImage: %v", err)
	}

	// Full memory: MEMORY.md + summary + sessions + monthly journal + 14-day retired ledger.
	mustExec(`INSERT INTO agent_memories (agent_id, revision, document) VALUES ($1, 3, $2::jsonb)`,
		srcGenMgmtID,
		`{"summary":"Release checklist & Tuesday 10:00 UTC cut window.","memory":"# Release Memory\n- Always run smoke tests before tagging.\n- Freeze main at 09:30 UTC Tuesdays.","sessions":{"room_hash_1":{"summary":"Cut v0.4.2 cleanly."}}}`)
	fpJournal := strings.Repeat("a", 64)
	mustExec(`INSERT INTO agent_memory_journal_entries (id, agent_id, month_key, work_item_id, entry_line, entry_source, entry_fingerprint, occurred_at)
		VALUES ($1, $2, '2026-12', NULL, '2026-12-10: Shipped release v2.0 rc1 with zero regressions.', 'memory_salvage', $3, now())`,
		idgen.New("memj"), srcGenMgmtID, fpJournal)
	fpRetired := strings.Repeat("b", 64)
	mustExec(`INSERT INTO agent_memory_retired_entries (id, agent_id, fingerprint, normalized_text, reason, retired_at, expires_at)
		VALUES ($1, $2, $3, 'deprecated staging host', 'forgotten', now(), now() + interval '14 days')`,
		idgen.New("memr"), srcGenMgmtID, fpRetired)

	// Bound Skills: (1) brand-kit with PNG + PDF + references/token-budget.md + binding.config, (2) legacy-audit disabled.
	uploadSkill := func(name string, files map[string][]byte, enabled bool, bindingCfg map[string]any) {
		t.Helper()
		rawZip, zErr := packSkillEntryZIP(SkillEntry{Name: name, Files: files})
		if zErr != nil {
			t.Fatalf("packSkillEntryZIP(%s): %v", name, zErr)
		}
		parsedSk, pErr := skill.ParseUploadedPackage(rawZip, name+".zip", skill.PackageLimits{
			MaxFiles:            config.SkillPackageMaxFiles,
			MaxFileBytes:        config.SkillPackageMaxFileBytes,
			MaxTotalBytes:       config.SkillPackageMaxTotalBytes,
			MaxCompressionRatio: 200,
		})
		if pErr != nil {
			t.Fatalf("ParseUploadedPackage(%s): %v", name, pErr)
		}
		uploadOpts := agentregistry.SkillPackageUploadOptions{
			InitialEnabled: &enabled,
			InitialConfig:  bindingCfg,
		}
		if len(bindingCfg) > 0 {
			uploadOpts.ConfigSchema = json.RawMessage(`{"type":"object","properties":{"strict":{"type":"boolean"}}}`)
		}
		if _, uErr := agentsSvc.UploadSkillPackageWithOptions(ctx, agentregistry.SponsorSkillUploadCaller(srcAccount), srcTenant, srcGenActorID, idgen.New("up"), parsedSk, uploadOpts); uErr != nil {
			t.Fatalf("UploadSkillPackageWithOptions(%s): %v", name, uErr)
		}
	}
	uploadSkill("brand-kit", map[string][]byte{
		"SKILL.md":                   []byte("---\nname: brand-kit\ndescription: Release brand assets\n---\nUse brand kit.\n"),
		"assets/badge.png":           minimalValidPNG,
		"docs/checklist.pdf":         minimalValidPDF,
		"references/token-budget.md": []byte("Keep prompt token budget under 6k.\n"),
	}, true, map[string]any{"strict": true})
	uploadSkill("legacy-audit", map[string][]byte{
		"SKILL.md": []byte("---\nname: legacy-audit\ndescription: Disabled legacy checks\n---\nOptional legacy audit.\n"),
	}, false, nil)

	// Routines: Direct room (daily + once_wait + event-triggered gmail) + Group room routine.
	srcDirectRoom, err := collab.OpenDirectRoom(ctx, srcAccount, srcTenant, srcGenActorID)
	if err != nil {
		t.Fatalf("OpenDirectRoom source: %v", err)
	}
	srcGroupRoomID := idgen.New("room")
	mustExec(`INSERT INTO rooms (id, tenant_id, name, created_by_actor_id) VALUES ($1, $2, 'Release War Room', $3)`,
		srcGroupRoomID, srcTenant, srcHuman)

	// 1) Daily direct routine (enabled=true)
	_, err = queries.CreateRoomReminder(ctx, store.CreateRoomReminderParams{
		ID:               idgen.New("rem"),
		TenantID:         srcTenant,
		RoomID:           srcDirectRoom.Room.Id,
		CreatedByActorID: srcHuman,
		Name:             "Morning Release Check",
		Instruction:      "Check overnight CI status.",
		MentionActorID:   pgtype.Text{String: srcGenActorID, Valid: true},
		CadenceKind:      pgtype.Text{String: "daily", Valid: true},
		Timezone:         "UTC",
		Hour:             pgtype.Int4{Int32: 9, Valid: true},
		Minute:           pgtype.Int4{Int32: 30, Valid: true},
		Enabled:          true,
		NextRunAt:        pgtype.Timestamptz{Time: time.Now().UTC().Add(time.Hour), Valid: true},
	})
	if err != nil {
		t.Fatalf("create daily routine: %v", err)
	}
	// 2) once_wait direct routine (enabled=true)
	_, err = queries.CreateRoomReminder(ctx, store.CreateRoomReminderParams{
		ID:               idgen.New("rem"),
		TenantID:         srcTenant,
		RoomID:           srcDirectRoom.Room.Id,
		CreatedByActorID: srcHuman,
		Name:             "Wait For Tag CI",
		Instruction:      "Report once GitHub CI completes.",
		MentionActorID:   pgtype.Text{String: srcGenActorID, Valid: true},
		CadenceKind:      pgtype.Text{String: "once_wait", Valid: true},
		Timezone:         "UTC",
		RunAt:            pgtype.Timestamptz{Time: time.Now().UTC().Add(2 * time.Hour), Valid: true},
		WaitEventSource:  pgtype.Text{String: "github", Valid: true},
		WaitEventKey:     pgtype.Text{String: "simplexai-labs/linger#42", Valid: true},
		WaitEventKinds:   []string{"check_suite.completed"},
		Enabled:          true,
		NextRunAt:        pgtype.Timestamptz{Time: time.Now().UTC().Add(2 * time.Hour), Valid: true},
	})
	if err != nil {
		t.Fatalf("create once_wait routine: %v", err)
	}
	// 3) Event-triggered direct routine (gmail)
	_, err = queries.CreateRoomReminder(ctx, store.CreateRoomReminderParams{
		ID:               idgen.New("rem"),
		TenantID:         srcTenant,
		RoomID:           srcDirectRoom.Room.Id,
		CreatedByActorID: srcHuman,
		Name:             "Triage Security Mail",
		Instruction:      "Summarize urgent security emails.",
		MentionActorID:   pgtype.Text{String: srcGenActorID, Valid: true},
		Timezone:         "UTC",
		TriggerSpec:      []byte(`[{"type":"gmail","match":{"kind":"label","label_id":"INBOX"}}]`),
		Enabled:          false,
	})
	if err != nil {
		t.Fatalf("create event-triggered routine: %v", err)
	}
	// 4) Group-room routine (must NOT be injected into Direct Room on import!)
	_, err = queries.CreateRoomReminder(ctx, store.CreateRoomReminderParams{
		ID:               idgen.New("rem"),
		TenantID:         srcTenant,
		RoomID:           srcGroupRoomID,
		CreatedByActorID: srcHuman,
		Name:             "War Room Standup",
		Instruction:      "Post release readiness into war room.",
		MentionActorID:   pgtype.Text{String: srcGenActorID, Valid: true},
		CadenceKind:      pgtype.Text{String: "daily", Valid: true},
		Timezone:         "UTC",
		Hour:             pgtype.Int4{Int32: 15, Valid: true},
		Minute:           pgtype.Int4{Int32: 0, Valid: true},
		Enabled:          true,
		NextRunAt:        pgtype.Timestamptz{Time: time.Now().UTC().Add(time.Hour), Valid: true},
	})
	if err != nil {
		t.Fatalf("create group routine: %v", err)
	}

	// Look Around config (enabled=true).
	if _, err := queries.UpsertAgentLookAroundConfig(ctx, store.UpsertAgentLookAroundConfigParams{
		AgentActorID:             srcGenActorID,
		TenantID:                 srcTenant,
		Enabled:                  true,
		CadencePreset:            "weekdays_4h",
		IntervalHours:            4,
		WeekdaysOnly:             true,
		ActiveHoursStart:         9,
		ActiveHoursEnd:           18,
		Timezone:                 "America/Los_Angeles",
		MaxDurationSec:           120,
		MaxActiveSuggestions:     10,
		FeaturedSuggestionsLimit: 3,
		ScopeReposJson:           []byte(`["simplexai-labs/linger"]`),
		ScopeChannelsJson:        []byte(`["#releases"]`),
		LastStatus:               "idle",
		UpdatedByActorID:         pgtype.Text{String: srcHuman, Valid: true},
	}); err != nil {
		t.Fatalf("UpsertAgentLookAroundConfig: %v", err)
	}

	// MCP Servers on Release Engineer + Tenant-Shared MCP.
	if _, err := mcpSvc.SetAgentInheritShared(ctx, srcAccount, srcTenant, srcGenActorID, true); err != nil {
		t.Fatalf("SetAgentInheritShared: %v", err)
	}
	pubURL := "https://mcp.example.com/public-docs"
	pubTools := []string{"search_docs", "get_page"}
	enabledTrue := true
	if _, err := mcpSvc.CreateAgentServer(ctx, srcAccount, srcTenant, srcGenActorID, httpapi.AgentMcpServerCreateRequest{
		Name:         "public-docs",
		Transport:    httpapi.AgentMcpTransportStreamableHttp,
		Url:          &pubURL,
		AllowedTools: &pubTools,
		Enabled:      &enabledTrue,
	}); err != nil {
		t.Fatalf("create public-docs MCP: %v", err)
	}
	authURL := "https://mcp.example.com/linear"
	authTools := []string{"list_issues"}
	authHeaders := map[string]string{"Authorization": "Bearer " + "syn_" + strings.Repeat("Z9x8", 6)}
	if _, err := mcpSvc.CreateAgentServer(ctx, srcAccount, srcTenant, srcGenActorID, httpapi.AgentMcpServerCreateRequest{
		Name:         "linear-api",
		Transport:    httpapi.AgentMcpTransportStreamableHttp,
		Url:          &authURL,
		Headers:      &authHeaders,
		AllowedTools: &authTools,
		Enabled:      &enabledTrue,
	}); err != nil {
		t.Fatalf("create linear-api MCP: %v", err)
	}
	stdioCmd := "npx"
	stdioArgs := []string{"-y", "@modelcontextprotocol/server-memory"}
	stdioEnv := map[string]string{"MEMORY_API_KEY": "syn_" + strings.Repeat("K7m3", 6)}
	stdioTools := []string{"read_graph"}
	if _, err := mcpSvc.CreateAgentServer(ctx, srcAccount, srcTenant, srcGenActorID, httpapi.AgentMcpServerCreateRequest{
		Name:         "local-npx",
		Transport:    httpapi.AgentMcpTransportStdio,
		Command:      &stdioCmd,
		Args:         &stdioArgs,
		Env:          &stdioEnv,
		AllowedTools: &stdioTools,
		Enabled:      &enabledTrue,
	}); err != nil {
		t.Fatalf("create stdio MCP: %v", err)
	}
	// Seed a local/intranet HTTP MCP row directly (simulating local-only host MCP) to test checklist preservation.
	mustExec(`INSERT INTO agent_mcp_servers (mcp_server_id, tenant_id, scope, agent_actor_id, name, transport, url, args_json, secret_metadata_json, allowed_tools_json, enabled, created_by_actor_id)
		VALUES ($1, $2, 'agent', $3, 'local-http', 'streamable_http', 'http://127.0.0.1:9000/mcp', '[]'::jsonb, '[{"key":"X-Local-Auth","kind":"header","masked_preview":"***"}]'::jsonb, '["ping"]'::jsonb, true, $4)`,
		idgen.New("mcp"), srcTenant, srcGenActorID, srcHuman)

	// Tenant-shared MCP server.
	sharedURL := "https://mcp.example.com/shared-kb"
	sharedTools := []string{"kb_query"}
	if _, err := mcpSvc.CreateTenantSharedServer(ctx, srcAccount, srcTenant, httpapi.AgentMcpServerCreateRequest{
		Name:         "tenant-shared-kb",
		Transport:    httpapi.AgentMcpTransportStreamableHttp,
		Url:          &sharedURL,
		AllowedTools: &sharedTools,
		Enabled:      &enabledTrue,
	}); err != nil {
		t.Fatalf("create tenant-shared MCP: %v", err)
	}

	// OAuth connection + grant, inbound webhook, external channel binding & asker.
	connID := idgen.New("econn")
	mustExec(`INSERT INTO external_connections (id, account_id, provider, upstream_connection_id, status, toolkit_slug, default_write_policy)
		VALUES ($1, $2, 'composio', 'up_conn_1', 'active', 'github', 'always_ask')`, connID, srcAccount)
	mustExec(`INSERT INTO external_connection_agent_grants (id, connection_id, tenant_id, agent_actor_id, represented_human_actor_id, status)
		VALUES ($1, $2, $3, $4, $5, 'active')`, idgen.New("egrant"), connID, srcTenant, srcGenActorID, srcHuman)
	mustExec(`INSERT INTO webhook_endpoints (id, tenant_id, owner_actor_id, name, target_agent_id, adapter, secret_ciphertext, secret_epoch, filters_json, rate_limit_per_hour, enabled, created_by_actor_id)
		VALUES ($1, $2, $3, 'deploy-hook', $4, 'github', $5, 1, '{"branch":"main"}'::jsonb, 30, true, $3)`,
		idgen.New("wh"), srcTenant, srcHuman, srcGenActorID, []byte("sealed-bytes"))
	mustExec(`INSERT INTO external_channel_bindings (id, tenant_id, agent_actor_id, provider, workspace_id, workspace_name, external_bot_id, external_bot_handle, owner_external_user_id, relay_route_id, credentials_ciphertext, credential_metadata_json, mirror_owner_replies, enabled, created_by_actor_id)
		VALUES ($1, $2, $3, 'slack', 'T_ENG_1', 'Engineering Slack', 'U_BOT', '@releasebot', 'U_OWNER', $4, $5, '{}'::jsonb, true, true, $6)`,
		"echb_"+strings.Repeat("a", 32), srcTenant, srcGenActorID, "ecrt_"+strings.Repeat("b", 32), []byte("sealed-ch"), srcHuman)
	mustExec(`INSERT INTO agent_external_askers (id, tenant_id, agent_actor_id, provider, workspace_id, external_user_id, display_name, granted_by_actor_id, status)
		VALUES ($1, $2, $3, 'slack', 'T_ENG_1', 'U_TEAMMATE', 'Jordan', $4, 'active')`,
		"eask_"+strings.Repeat("c", 32), srcTenant, srcGenActorID, srcHuman)

	// Workspace-level modules in source tenant: L1 Personal Profile, L1 User Memory, My Rules, Voice Settings, System Model Routes, Privacy Router.
	profRevID := idgen.New("pprof")
	profileJSON := `{"name":"Alex Source","background":{"overview":"Staff platform engineer","points":[{"title":"Focus","text":"Cross-device migration"}]},"communication_style":{"overview":"Direct and concise"},"working_style":{"overview":"Test-driven"},"preferences":{"overview":"Local-first"},"writing_style":{"overview":"Structured"}}`
	mustExec(`INSERT INTO personal_profile_revisions (id, tenant_id, owner_actor_id, prompt_version, markdown, profile, source_apps)
		VALUES ($1, $2, $3, 'v2', '# Alex Source\nStaff platform engineer', $4::jsonb, ARRAY['github'])`,
		profRevID, srcTenant, srcHuman, profileJSON)
	mustExec(`INSERT INTO personal_profile_currents (tenant_id, owner_actor_id, revision_id) VALUES ($1, $2, $3)`,
		srcTenant, srcHuman, profRevID)
	mustExec(`INSERT INTO user_memory_revisions (tenant_id, owner_actor_id, version, sections, markdown, source)
		VALUES ($1, $2, 1, '{"profile":[{"text":"Works on LingerX","date":"2026-12-01"}]}'::jsonb, '## Profile\n- Works on LingerX\n', 'profile')`,
		srcTenant, srcHuman)
	mustExec(`INSERT INTO proactive_guidelines (tenant_id, owner_actor_id, version, rules, deleted_rules, clues, change_note)
		VALUES ($1, $2, 1, '[{"id":"rule_1","text":"Always require confirmation before force-pushing","source":"user","created_at":"2026-12-01T00:00:00Z"}]'::jsonb, '[]'::jsonb, '[]'::jsonb, 'initial')`,
		srcTenant, srcHuman)
	mustExec(`INSERT INTO voice_settings (account_id, tenant_id, speech_provider, local_model_id, language, silence_timeout_seconds, use_gpu, keep_loaded_seconds, tts_show_read_button, tts_auto_read_reply, tts_engine, tts_model_id, tts_voice, tts_speed, tts_volume, tts_coexist_policy)
		VALUES ($1, $2, 'local', 'whisper-large-v3', 'zh', 8, true, 600, true, false, 'local', 'kokoro-82m', 'af_heart', 1.15, 85, 'keep_both')`,
		srcAccount, srcTenant)
	mustExec(`INSERT INTO system_model_routes (tenant_id, owner_actor_id, workload_kind, mode, computer_id, local_runtime_type, runtime_model, runtime_reasoning_effort)
		VALUES ($1, $2, 'memory', 'custom', $3, 'claude', 'claude-sonnet-4-5', 'medium')`,
		srcTenant, srcHuman, srcComputer)
	mustExec(`INSERT INTO local_privacy_router_configs (tenant_id, computer_id, policy_json, glossary_json, reference_model_id)
		VALUES ($1, $2, '{"mode":"strict","block_categories":["credentials","pii"],"max_high_risk_before_block":2,"local_classifier_enabled":true,"classifier_engine":"mlx"}'::jsonb, '[{"term":"Project Aurora","category":"project","case_sensitive":true,"whole_word":true}]'::jsonb, 'qwen3-8b')`,
		srcTenant, srcComputer)

	// =========================================================================
	// 3. Test (a): Secret Block + Safe RedactedSnippet + Auto-Redaction Export
	// =========================================================================
	realSyntheticKey := "sk" + "-proj-" + strings.Repeat("Ab3d9Z", 5)
	mustExec(`UPDATE agent_registrations SET instructions = $2 WHERE actor_id = $1`,
		srcGenActorID, benignSoul+"\nTemporary leaked key: "+realSyntheticKey+"\n")

	blockedRes, err := pkgSvc.ExportForSponsor(ctx, srcAccount, srcTenant, srcGenActorID, DefaultExportOptions())
	if err != nil {
		t.Fatalf("ExportForSponsor(blocked): %v", err)
	}
	if !blockedRes.Blocked || len(blockedRes.Archive) != 0 || len(blockedRes.Findings) == 0 {
		t.Fatalf("expected secret-blocked export, got blocked=%v findings=%+v", blockedRes.Blocked, blockedRes.Findings)
	}
	if !strings.Contains(blockedRes.Findings[0].RedactedSnippet, "[REDACTED]") || strings.Contains(blockedRes.Findings[0].RedactedSnippet, realSyntheticKey) {
		t.Fatalf("RedactedSnippet unsafe or missing: %+v", blockedRes.Findings[0])
	}

	redactOpts := DefaultExportOptions()
	redactOpts.RedactSecrets = true
	redactedRes, err := pkgSvc.ExportForSponsor(ctx, srcAccount, srcTenant, srcGenActorID, redactOpts)
	if err != nil {
		t.Fatalf("ExportForSponsor(RedactSecrets=true): %v", err)
	}
	if redactedRes.Blocked || len(redactedRes.Archive) == 0 || len(redactedRes.Redactions) == 0 {
		t.Fatalf("expected auto-redacted export, got blocked=%v redactions=%+v", redactedRes.Blocked, redactedRes.Redactions)
	}
	if bytes.Contains(redactedRes.Archive, []byte(realSyntheticKey)) {
		t.Fatal("auto-redacted archive leaked raw secret")
	}
	// Verify live Agent instructions in DB were NOT mutated by auto-redaction.
	var liveInstr string
	if err := pool.QueryRow(ctx, `SELECT instructions FROM agent_registrations WHERE actor_id = $1`, srcGenActorID).Scan(&liveInstr); err != nil {
		t.Fatalf("check live instructions: %v", err)
	}
	if !strings.Contains(liveInstr, realSyntheticKey) {
		t.Fatal("auto-redaction unexpectedly mutated live DB Agent instructions")
	}

	// Restore clean benign instructions (still containing Git SHA, SHA-256, project_key, and keychain prose!).
	mustExec(`UPDATE agent_registrations SET instructions = $2 WHERE actor_id = $1`, srcGenActorID, benignSoul)

	// =========================================================================
	// 4. Test (b) Plaintext Bundle Export & (c) Argon2id+AES-256-GCM Encrypted Bundle Export
	// =========================================================================
	clientPrefs := map[string]any{
		"theme":          "dark",
		"interface_mode": "expert",
		"language":       "zh-CN",
		"primary_nav":    []any{"messages", "agents", "wiki"},
	}
	bundleOpts := DefaultBundleExportOptions()
	bundleOpts.IncludeAllAgents = true
	bundleOpts.IncludePersonalProfile = true
	bundleOpts.IncludeMyRules = true
	bundleOpts.IncludeAccountSettings = true
	bundleOpts.ClientPreferences = clientPrefs

	plainBundle, err := pkgSvc.ExportBundleForSponsor(ctx, srcAccount, srcTenant, bundleOpts)
	if err != nil {
		t.Fatalf("ExportBundleForSponsor(plaintext): %v", err)
	}
	if plainBundle.Blocked || plainBundle.Encrypted || plainBundle.BundleManifest == nil || len(plainBundle.BundleManifest.Agents) != 4 {
		t.Fatalf("unexpected plaintext bundle: blocked=%v enc=%v findings=%+v manifest=%+v", plainBundle.Blocked, plainBundle.Encrypted, plainBundle.Findings, plainBundle.BundleManifest)
	}

	passphrase := "cross-device-migration-passphrase-2026"
	encOpts := bundleOpts
	encOpts.Passphrase = passphrase
	encBundle, err := pkgSvc.ExportBundleForSponsor(ctx, srcAccount, srcTenant, encOpts)
	if err != nil {
		t.Fatalf("ExportBundleForSponsor(encrypted): %v", err)
	}
	if encBundle.Blocked || !encBundle.Encrypted || !IsEncryptedEnvelope(encBundle.Archive) {
		t.Fatalf("expected encrypted bundle, got blocked=%v enc=%v", encBundle.Blocked, encBundle.Encrypted)
	}

	// Missing passphrase -> ErrPassphraseRequired; wrong passphrase -> ErrInvalidPassphrase.
	if _, err := pkgSvc.ImportForSponsor(ctx, dstAccount, dstTenant, encBundle.Archive, DefaultImportOptions()); !errors.Is(err, ErrPassphraseRequired) {
		t.Fatalf("missing passphrase err=%v want ErrPassphraseRequired", err)
	}
	wrongPassOpts := DefaultImportOptions()
	wrongPassOpts.Passphrase = "wrong-passphrase-value"
	if _, err := pkgSvc.ImportForSponsor(ctx, dstAccount, dstTenant, encBundle.Archive, wrongPassOpts); !errors.Is(err, ErrInvalidPassphrase) {
		t.Fatalf("wrong passphrase err=%v want ErrInvalidPassphrase", err)
	}

	// Sandbox preview chat strictly refuses encrypted backup.
	previewRunner := NewPreviewChatRunner(stubCompleter{fn: func(context.Context, PreviewCompletionRequest) (string, error) {
		return "nope", nil
	}}, 1)
	if _, err := previewRunner.RunForCaller(ctx, dstTenant+":"+dstHuman, encBundle.Archive, []PreviewMessage{{Role: "user", Content: "hi"}}); !errors.Is(err, ErrEncryptedPackageNotAllowed) {
		t.Fatalf("preview encrypted err=%v want ErrEncryptedPackageNotAllowed", err)
	}

	// =========================================================================
	// 5. Test (d): Import Encrypted Bundle into Brand-New 0-Agent Target Tenant (Different Harness/Model)
	// =========================================================================
	// 5a. Dry-run preview against 0-Agent tenant with Codex-only computer.
	dryOpts := DefaultImportOptions()
	dryOpts.DryRun = true
	dryOpts.Passphrase = passphrase
	dryOutcome, err := pkgSvc.ImportForSponsor(ctx, dstAccount, dstTenant, encBundle.Archive, dryOpts)
	if err != nil {
		t.Fatalf("ImportForSponsor(dry_run): %v", err)
	}
	if !dryOutcome.DryRun || !dryOutcome.Encrypted || dryOutcome.PackageKind != BundlePackageKind {
		t.Fatalf("unexpected dry-run envelope: %+v", dryOutcome)
	}
	if len(dryOutcome.AvailableComputers) != 1 || dryOutcome.AvailableComputers[0].ComputerID != dstComputer {
		t.Fatalf("expected target computer %s in AvailableComputers, got %+v", dstComputer, dryOutcome.AvailableComputers)
	}
	if len(dryOutcome.Agents) != 4 {
		t.Fatalf("expected 4 agents in dry-run (Another Me + 2 starters + Release Engineer), got %d", len(dryOutcome.Agents))
	}
	for _, ag := range dryOutcome.Agents {
		if ag.RuntimeResolution.Status != "resolved" || ag.RuntimeResolution.MatchKind != "cross_harness_fallback" || ag.RuntimeResolution.RuntimeType != "codex" || ag.RuntimeResolution.Model != "openai/gpt-5.4" {
			t.Fatalf("expected cross_harness_fallback to codex/openai/gpt-5.4 for %s, got %+v", ag.Slug, ag.RuntimeResolution)
		}
	}
	if dryOutcome.WorkspacePreview == nil || !dryOutcome.WorkspacePreview.HasPersonalProfile || !dryOutcome.WorkspacePreview.HasUserMemory || dryOutcome.WorkspacePreview.MyRulesCount != 1 || !dryOutcome.WorkspacePreview.HasVoiceSettings || dryOutcome.WorkspacePreview.SystemModelRouteCount != 1 || !dryOutcome.WorkspacePreview.HasPrivacyRouter || !dryOutcome.WorkspacePreview.HasClientPreferences || dryOutcome.WorkspacePreview.SharedMCPsCount != 1 {
		t.Fatalf("unexpected WorkspacePreview: %+v", dryOutcome.WorkspacePreview)
	}
	var dstAgentCountBefore int
	_ = pool.QueryRow(ctx, `SELECT count(*) FROM agent_registrations WHERE tenant_id = $1`, dstTenant).Scan(&dstAgentCountBefore)
	if dstAgentCountBefore != 0 {
		t.Fatalf("dry-run wrote %d agents into clean target tenant", dstAgentCountBefore)
	}

	// 5b. Confirmed full-machine migration import into clean 0-Agent target tenant.
	impOpts := DefaultImportOptions()
	impOpts.DryRun = false
	impOpts.Passphrase = passphrase
	outcome, err := pkgSvc.ImportForSponsor(ctx, dstAccount, dstTenant, encBundle.Archive, impOpts)
	if err != nil {
		t.Fatalf("ImportForSponsor(confirmed): %v", err)
	}
	if outcome.DryRun || !outcome.Encrypted || len(outcome.Agents) != 4 {
		t.Fatalf("unexpected confirmed outcome: dry=%v enc=%v agents=%d", outcome.DryRun, outcome.Encrypted, len(outcome.Agents))
	}

	var importedAM, importedGen *ImportedAgentSummary
	for _, ag := range outcome.Agents {
		if ag.ImportedAgent == nil {
			t.Fatalf("agent %s missing ImportedAgent summary", ag.Slug)
		}
		if ag.ImportedAgent.DirectRoomID == "" {
			t.Fatalf("agent %s missing DirectRoomID after import", ag.Slug)
		}
		if ag.AgentType == "anotherme" {
			importedAM = ag.ImportedAgent
		} else if ag.Slug == "release-engineer" {
			importedGen = ag.ImportedAgent
		}
	}
	if importedAM == nil || importedGen == nil {
		t.Fatalf("expected both Another Me and General Agent imported: am=%+v gen=%+v", importedAM, importedGen)
	}
	if importedAM.Action != "merged" {
		t.Fatalf("expected Another Me action='merged', got %q", importedAM.Action)
	}
	if importedGen.Action != "created" || !importedGen.HasAvatarImage || !importedGen.MemoryImported || importedGen.SkillsImported != 2 || !importedGen.LookAroundImported {
		t.Fatalf("unexpected Release Engineer import summary: %+v", importedGen)
	}

	// Verify strictly 1 Another Me in target tenant with merged instructions.
	var amCount int
	var dstAMInstr string
	if err := pool.QueryRow(ctx, `SELECT count(*), max(instructions) FROM agent_registrations WHERE tenant_id = $1 AND agent_type = 'anotherme' AND status = 'active'`, dstTenant).Scan(&amCount, &dstAMInstr); err != nil {
		t.Fatalf("query target Another Me: %v", err)
	}
	if amCount != 1 || !strings.Contains(dstAMInstr, "engineering precision") {
		t.Fatalf("unexpected target Another Me: count=%d instr=%q", amCount, dstAMInstr)
	}

	// Verify Release Engineer DB state: avatar_image, inherit_shared_mcps, memory summary + revision source='import' + journal + retired.
	var dstGenMgmtID, dstAvatarImg string
	var dstInheritShared bool
	if err := pool.QueryRow(ctx, `SELECT agent_management_id, COALESCE(avatar_image, ''), inherit_shared_mcps FROM agent_registrations WHERE actor_id = $1`, importedGen.ActorID).Scan(&dstGenMgmtID, &dstAvatarImg, &dstInheritShared); err != nil {
		t.Fatalf("query target Release Engineer: %v", err)
	}
	if dstAvatarImg == "" || !dstInheritShared {
		t.Fatalf("expected custom avatar_image and inherit_shared_mcps=true, got avatar_len=%d inherit=%v", len(dstAvatarImg), dstInheritShared)
	}
	var dstMemRaw []byte
	if err := pool.QueryRow(ctx, `SELECT document FROM agent_memories WHERE agent_id = $1`, dstGenMgmtID).Scan(&dstMemRaw); err != nil {
		t.Fatalf("query target agent_memories: %v", err)
	}
	var dstMemDoc struct {
		Summary string `json:"summary"`
		Memory  string `json:"memory"`
	}
	_ = json.Unmarshal(dstMemRaw, &dstMemDoc)
	if strings.TrimSpace(dstMemDoc.Summary) == "" || !strings.Contains(dstMemDoc.Memory, "smoke tests") {
		t.Fatalf("target memory summary/body missing: %+v", dstMemDoc)
	}
	var memRevSource string
	if err := pool.QueryRow(ctx, `SELECT source FROM agent_memory_revisions WHERE agent_id = $1 ORDER BY created_at DESC LIMIT 1`, dstGenMgmtID).Scan(&memRevSource); err != nil {
		t.Fatalf("query agent_memory_revisions: %v", err)
	}
	if memRevSource != "import" {
		t.Fatalf("expected agent_memory_revisions.source='import', got %q", memRevSource)
	}
	var journalCount, retiredCount int
	_ = pool.QueryRow(ctx, `SELECT count(*) FROM agent_memory_journal_entries WHERE agent_id = $1`, dstGenMgmtID).Scan(&journalCount)
	_ = pool.QueryRow(ctx, `SELECT count(*) FROM agent_memory_retired_entries WHERE agent_id = $1`, dstGenMgmtID).Scan(&retiredCount)
	if journalCount != 1 || retiredCount != 1 {
		t.Fatalf("expected 1 journal & 1 retired entry, got journal=%d retired=%d", journalCount, retiredCount)
	}

	// Verify Skills: brand-kit enabled with binding.config + PNG/PDF/token-budget.md; legacy-audit disabled.
	skillRows, err := pool.Query(ctx, `
		SELECT sk.name, b.enabled, b.config::text
		FROM agent_skill_bindings b
		JOIN skills sk ON sk.skill_id = b.skill_id
		WHERE b.tenant_id = $1 AND b.agent_actor_id = $2
	`, dstTenant, importedGen.ActorID)
	if err != nil {
		t.Fatalf("query target skill bindings: %v", err)
	}
	defer skillRows.Close()
	skillEnabledByName := map[string]bool{}
	skillConfigByName := map[string]string{}
	for skillRows.Next() {
		var name, cfgText string
		var enabled bool
		if err := skillRows.Scan(&name, &enabled, &cfgText); err != nil {
			t.Fatalf("scan target skill binding: %v", err)
		}
		skillEnabledByName[name] = enabled
		skillConfigByName[name] = cfgText
	}
	if len(skillEnabledByName) != 2 {
		t.Fatalf("expected 2 target skill bindings, got %d: %+v", len(skillEnabledByName), skillEnabledByName)
	}
	if !skillEnabledByName["brand-kit"] || !strings.Contains(skillConfigByName["brand-kit"], `"strict"`) {
		t.Fatalf("brand-kit skill state/config mismatch: enabled=%v cfg=%s", skillEnabledByName["brand-kit"], skillConfigByName["brand-kit"])
	}
	if skillEnabledByName["legacy-audit"] {
		t.Fatal("disabled skill legacy-audit was unexpectedly enabled after import")
	}

	// Verify MCP servers: public-docs enabled + allowed_tools; linear-api disabled + allowed_tools; local-npx stdio disabled + allowed_tools.
	dstMCPList, err := mcpSvc.ListAgentServers(ctx, dstAccount, dstTenant, importedGen.ActorID)
	if err != nil {
		t.Fatalf("ListAgentServers target: %v", err)
	}
	mcpByName := map[string]httpapi.AgentMcpServer{}
	for _, s := range dstMCPList.Servers {
		mcpByName[s.Name] = s
	}
	if srv, ok := mcpByName["public-docs"]; !ok || !srv.Enabled || !slices.Equal(srv.AllowedTools, []string{"get_page", "search_docs"}) {
		t.Fatalf("public-docs MCP mismatch: ok=%v srv=%+v", ok, srv)
	}
	if srv, ok := mcpByName["linear-api"]; !ok || srv.Enabled || !slices.Equal(srv.AllowedTools, []string{"list_issues"}) {
		t.Fatalf("linear-api MCP mismatch (must be disabled with allowed_tools): ok=%v srv=%+v", ok, srv)
	}
	if srv, ok := mcpByName["local-npx"]; !ok || srv.Enabled || srv.Transport != httpapi.AgentMcpTransportStdio || !slices.Equal(srv.AllowedTools, []string{"read_graph"}) {
		t.Fatalf("local-npx stdio MCP mismatch (must be disabled with allowed_tools): ok=%v srv=%+v", ok, srv)
	}

	// Verify Routines: Direct Room has 3 disabled routines (daily, once_wait, event-triggered); group routine NOT in Direct Room!
	dstReminders, err := queries.ListRoomReminders(ctx, store.ListRoomRemindersParams{
		RoomID:    importedGen.DirectRoomID,
		TenantID:  dstTenant,
		ListLimit: 50,
	})
	if err != nil {
		t.Fatalf("ListRoomReminders target: %v", err)
	}
	if len(dstReminders) != 3 {
		t.Fatalf("expected 3 direct-room routines (excluding group routine), got %d: %+v", len(dstReminders), dstReminders)
	}
	for _, r := range dstReminders {
		if r.Enabled {
			t.Fatalf("imported routine %q must be disabled by default", r.Name)
		}
		if r.Name == "War Room Standup" {
			t.Fatal("group-room routine was erroneously injected into Direct Room")
		}
	}

	// Verify Look Around persisted with enabled=false.
	dstLA, err := queries.GetAgentLookAroundConfig(ctx, store.GetAgentLookAroundConfigParams{
		TenantID:     dstTenant,
		AgentActorID: importedGen.ActorID,
	})
	if err != nil {
		t.Fatalf("GetAgentLookAroundConfig target: %v", err)
	}
	if dstLA.Enabled || dstLA.Timezone != "America/Los_Angeles" {
		t.Fatalf("target Look Around mismatch (must be disabled): %+v", dstLA)
	}

	// Verify Workspace Modules restored in target tenant!
	if outcome.WorkspaceImport == nil || outcome.WorkspaceImport.PersonalProfileAction == "" || outcome.WorkspaceImport.UserMemoryAction == "" || outcome.WorkspaceImport.MyRulesAction == "" || outcome.WorkspaceImport.AccountProfileAction == "" || outcome.WorkspaceImport.VoiceSettingsAction == "" || outcome.WorkspaceImport.SystemModelRoutesApplied != 1 || outcome.WorkspaceImport.PrivacyRouterAction == "" || outcome.WorkspaceImport.SharedMCPsImported != 1 {
		t.Fatalf("unexpected WorkspaceImport summary: %+v", outcome.WorkspaceImport)
	}
	if outcome.WorkspaceImport.ClientPreferences["interface_mode"] != "expert" || outcome.WorkspaceImport.ClientPreferences["theme"] != "dark" {
		t.Fatalf("client_preferences did not round-trip: %+v", outcome.WorkspaceImport.ClientPreferences)
	}
	var dstVoiceLang string
	var dstCustomVocab, dstSpokenLangs []byte
	var dstSummaryOutLang *string
	if err := pool.QueryRow(ctx, `SELECT language, custom_vocabulary, spoken_languages, summary_output_language FROM voice_settings WHERE account_id = $1 AND tenant_id = $2`, dstAccount, dstTenant).Scan(&dstVoiceLang, &dstCustomVocab, &dstSpokenLangs, &dstSummaryOutLang); err != nil || dstVoiceLang != "zh" {
		t.Fatalf("target voice_settings not restored: err=%v lang=%q", err, dstVoiceLang)
	}
	if string(dstCustomVocab) != "[]" || string(dstSpokenLangs) != "[]" || dstSummaryOutLang != nil {
		t.Fatalf("expected clean defaults for imported voice_settings, got vocab=%s spoken=%s summary_out=%v", string(dstCustomVocab), string(dstSpokenLangs), dstSummaryOutLang)
	}
	for _, w := range outcome.WorkspaceImport.Warnings {
		if strings.Contains(strings.ToLower(w), "voice") {
			t.Fatalf("unexpected voice settings import warning: %q", w)
		}
	}
	// Seed personal vocabulary/languages on target account and verify replace
	// import preserves them without clobbering or crashing.
	mustExec(`UPDATE voice_settings SET custom_vocabulary = '["oMLX","LingerX"]'::jsonb, spoken_languages = '["zh","en"]'::jsonb, summary_output_language = 'ja' WHERE account_id = $1 AND tenant_id = $2`, dstAccount, dstTenant)
	replaceAction, replaceWarn, replaceErr := pkgSvc.importVoiceSettings(ctx, store.New(pool), dstAccount, dstTenant, WorkspaceVoiceSettings{
		SpeechProvider:   "cloud",
		Language:         "en",
		TTSEngine:        "local",
		TTSCoexistPolicy: "yield_to_llm",
	}, dstComputer, WorkspaceMergeReplace)
	if replaceErr != nil || replaceAction != "replaced" || replaceWarn != "" {
		t.Fatalf("replace importVoiceSettings = (%q, %q, %v)", replaceAction, replaceWarn, replaceErr)
	}
	if err := pool.QueryRow(ctx, `SELECT language, custom_vocabulary, spoken_languages, summary_output_language FROM voice_settings WHERE account_id = $1 AND tenant_id = $2`, dstAccount, dstTenant).Scan(&dstVoiceLang, &dstCustomVocab, &dstSpokenLangs, &dstSummaryOutLang); err != nil {
		t.Fatalf("read replaced voice_settings: %v", err)
	}
	if dstVoiceLang != "en" || string(dstCustomVocab) != `["oMLX", "LingerX"]` && string(dstCustomVocab) != `["oMLX","LingerX"]` || string(dstSpokenLangs) != `["zh", "en"]` && string(dstSpokenLangs) != `["zh","en"]` || dstSummaryOutLang == nil || *dstSummaryOutLang != "ja" {
		t.Fatalf("replace importVoiceSettings failed to preserve personal vocab/languages: lang=%q vocab=%s spoken=%s out=%v", dstVoiceLang, string(dstCustomVocab), string(dstSpokenLangs), dstSummaryOutLang)
	}
	var dstProfileOrg string
	if err := pool.QueryRow(ctx, `SELECT profile_organization FROM accounts WHERE id = $1`, dstAccount).Scan(&dstProfileOrg); err != nil || dstProfileOrg != "SimplexAI Labs" {
		t.Fatalf("target account profile not restored: err=%v org=%q", err, dstProfileOrg)
	}
	var dstPrivacyMode string
	if err := pool.QueryRow(ctx, `SELECT policy_json->>'mode' FROM local_privacy_router_configs WHERE tenant_id = $1 AND computer_id = $2`, dstTenant, dstComputer).Scan(&dstPrivacyMode); err != nil || dstPrivacyMode != "strict" {
		t.Fatalf("target privacy router config not restored: err=%v mode=%q", err, dstPrivacyMode)
	}

	// Verify Post-import Checklist covers every required follow-up category!
	checklistCats := map[string]bool{}
	for _, item := range outcome.PostImportChecklist {
		checklistCats[item.Category] = true
	}
	for _, wantCat := range []string{
		"runtime_mapping",
		"oauth_connector",
		"mcp_credentials",
		"mcp_stdio_review",
		"mcp_local_http",
		"routine_enable",
		"group_routine",
		"look_around_enable",
		"webhook_recreate",
		"external_channel_reconnect",
	} {
		if !checklistCats[wantCat] {
			t.Fatalf("expected PostImportChecklist to include category %q; got %+v", wantCat, checklistCats)
		}
	}

	// Verify NotifyAgentRegistrationChanged was called!
	if len(mgmtSpy.snapshot()) == 0 {
		t.Fatal("expected NotifyAgentRegistrationChanged to be called on confirmed import")
	}

	// =========================================================================
	// 6. Verify Re-Import Skill Deduplication (No Duplicate skills Rows) & Another Me Non-Duplication
	// =========================================================================
	var skillsBeforeReimport int
	_ = pool.QueryRow(ctx, `SELECT count(*) FROM skills WHERE tenant_id = $1`, dstTenant).Scan(&skillsBeforeReimport)

	reimportOpts := DefaultImportOptions()
	reimportOpts.ConflictPolicy = ConflictPolicyRename
	reOutcome, err := pkgSvc.ImportForSponsor(ctx, dstAccount, dstTenant, plainBundle.Archive, reimportOpts)
	if err != nil {
		t.Fatalf("re-import plaintext bundle: %v", err)
	}
	var skillsAfterReimport, amCountAfter int
	_ = pool.QueryRow(ctx, `SELECT count(*) FROM skills WHERE tenant_id = $1`, dstTenant).Scan(&skillsAfterReimport)
	_ = pool.QueryRow(ctx, `SELECT count(*) FROM agent_registrations WHERE tenant_id = $1 AND agent_type = 'anotherme' AND status = 'active'`, dstTenant).Scan(&amCountAfter)
	if skillsAfterReimport != skillsBeforeReimport {
		t.Fatalf("re-import cloned duplicate skills rows: before=%d after=%d", skillsBeforeReimport, skillsAfterReimport)
	}
	if amCountAfter != 1 {
		t.Fatalf("re-import duplicated Another Me: count=%d", amCountAfter)
	}
	reusedCount := 0
	for _, ag := range reOutcome.Agents {
		if ag.ImportedAgent != nil {
			reusedCount += ag.ImportedAgent.SkillsReused
		}
	}
	if reusedCount < 2 {
		t.Fatalf("expected >=2 reused skills on re-import, got %d", reusedCount)
	}

	// =========================================================================
	// 7. Verify Legacy v1.0 Archive Without memory_state.json Synthesizes Non-Empty Summary
	// =========================================================================
	var v1Buf bytes.Buffer
	zw := zip.NewWriter(&v1Buf)
	w1, _ := zw.Create("manifest.json")
	_, _ = w1.Write([]byte(`{"schema_version":"1.0","package_kind":"linger-agent","exported_at":"2026-01-01T00:00:00Z","agent":{"name":"Legacy V1 Migrator","description":"Legacy package"}}`))
	w2, _ := zw.Create("SOUL.md")
	_, _ = w2.Write([]byte("# Legacy V1 Migrator\n\nAssist with legacy migrations.\n"))
	w3, _ := zw.Create("MEMORY.md")
	_, _ = w3.Write([]byte("# Working Memory\n\n## Architecture Decisions\n- Keep zero SQL migrations.\n- Synthesize summary on v1 import.\n"))
	_ = zw.Close()

	v1Outcome, err := pkgSvc.ImportForSponsor(ctx, dstAccount, dstTenant, v1Buf.Bytes(), DefaultImportOptions())
	if err != nil {
		t.Fatalf("ImportForSponsor(v1.0): %v", err)
	}
	if v1Outcome.ImportedAgent == nil || !v1Outcome.ImportedAgent.MemoryImported || v1Outcome.ImportedAgent.DirectRoomID == "" {
		t.Fatalf("unexpected v1.0 import outcome: %+v", v1Outcome.ImportedAgent)
	}
	var v1MgmtID string
	_ = pool.QueryRow(ctx, `SELECT agent_management_id FROM agent_registrations WHERE actor_id = $1`, v1Outcome.ImportedAgent.ActorID).Scan(&v1MgmtID)
	var v1MemRaw []byte
	_ = pool.QueryRow(ctx, `SELECT document FROM agent_memories WHERE agent_id = $1`, v1MgmtID).Scan(&v1MemRaw)
	var v1Doc struct {
		Summary string `json:"summary"`
		Memory  string `json:"memory"`
	}
	_ = json.Unmarshal(v1MemRaw, &v1Doc)
	if strings.TrimSpace(v1Doc.Summary) == "" {
		t.Fatalf("v1.0 import failed to synthesize non-empty memory summary: %s", string(v1MemRaw))
	}
	_ = fmt.Sprintf("verified v1 summary: %s", v1Doc.Summary)
}

func TestExportImportCrossDeviceBreakpoints1074PostgresE2E(t *testing.T) {
	t.Parallel()
	pool := setupIsolatedMigratedPool(t)
	ctx := t.Context()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))

	artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 64<<20)
	if err != nil {
		t.Fatalf("artifactstore.NewLocalStore: %v", err)
	}
	box, err := secretbox.New(base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{0x53}, 32)))
	if err != nil {
		t.Fatalf("secretbox.New: %v", err)
	}
	mgmtSpy := &spyAgentManagement{}
	runtimeState := agentruntimestate.New(pool)
	cards := typedcard.New(pool)
	collab := collaboration.New(pool, artifacts, nil, cards, []byte("test-signing-key-32-bytes-long!!"), logger)
	agentsSvc := agentregistry.New(pool, artifacts, collab, mgmtSpy, logger)
	mcpSvc := mcpserver.New(pool, box, nil, logger)
	pkgSvc := NewService(pool, artifacts, agentsSvc, runtimeState, collab, mcpSvc, logger)
	queries := store.New(pool)

	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, execErr := pool.Exec(ctx, sql, args...); execErr != nil {
			t.Fatalf("SQL failed: %v\n%s", execErr, sql)
		}
	}

	tenantID := "ten_1074"
	ownerAccount := "acc_owner_1074"
	adminAccount := "acc_admin_1074"
	ownerHuman := "actor_owner_1074"
	adminHuman := "actor_admin_1074"
	compOld := "comp_old_mac_1074"
	grantOld := "grant_old_1074"
	compNew := "comp_new_linux_1074"
	grantNew := "grant_new_1074"
	compForeign := "comp_foreign_1074"
	grantForeign := "grant_foreign_1074"

	mustExec(`INSERT INTO accounts (id, email, password_hash, profile_bio, profile_organization) VALUES
		($1, 'owner1074@example.com', 'hash_o', 'Owner bio', 'Linger'),
		($2, 'admin1074@example.com', 'hash_a', 'Admin bio', 'Linger')`, ownerAccount, adminAccount)
	mustExec(`INSERT INTO actors (id, tenant_id, kind, display_name, account_id) VALUES
		($1, $3, 'human', 'Owner Human', $4),
		($2, $3, 'human', 'Admin Human', $5)`, ownerHuman, adminHuman, tenantID, ownerAccount, adminAccount)

	// Two owner computers (compOld online with Claude, compNew online with Codex) plus a foreign computer owned by admin.
	mustExec(`
		INSERT INTO local_computers(computer_id, display_name, status, owner_tenant_id, owner_actor_id, runtime_inventory, workspace_grants, runtime_diagnostics, last_seen_at)
		VALUES
		($1, 'Old Mac', 'online', $3, $4, '["claude"]',
			jsonb_build_array(jsonb_build_object('grant_id', $2::text, 'tenant_id', $3::text, 'scope', 'owner', 'label', 'Old WS', 'mode', 'workspace-write')),
			jsonb_build_array(jsonb_build_object('type', 'claude', 'status', 'ready', 'protocol', 'stream-json', 'checked_at', to_jsonb(now()),
				'models', jsonb_build_array(jsonb_build_object('id', 'claude-sonnet-4-5', 'label', 'Sonnet 4.5', 'allowed_reasoning_effort', jsonb_build_array('medium', 'high'), 'default_reasoning_effort', 'medium')))),
			now()),
		($5, 'New Linux Node', 'online', $3, $4, '["codex"]',
			jsonb_build_array(jsonb_build_object('grant_id', $6::text, 'tenant_id', $3::text, 'scope', 'owner', 'label', 'Linux WS', 'mode', 'workspace-write')),
			jsonb_build_array(jsonb_build_object('type', 'codex', 'status', 'ready', 'protocol', 'app-server', 'checked_at', to_jsonb(now()),
				'models', jsonb_build_array(jsonb_build_object('id', 'openai/gpt-5.4', 'label', 'GPT-5.4', 'allowed_reasoning_effort', jsonb_build_array('medium', 'high'), 'default_reasoning_effort', 'high')))),
			now()),
		($7, 'Admin Machine', 'online', $3, $8, '["codex"]',
			jsonb_build_array(jsonb_build_object('grant_id', $9::text, 'tenant_id', $3::text, 'scope', 'owner', 'label', 'Admin WS', 'mode', 'workspace-write')),
			jsonb_build_array(jsonb_build_object('type', 'codex', 'status', 'ready', 'protocol', 'app-server', 'checked_at', to_jsonb(now()),
				'models', jsonb_build_array(jsonb_build_object('id', 'openai/gpt-5.4', 'label', 'GPT-5.4')))),
			now())`,
		compOld, grantOld, tenantID, ownerHuman,
		compNew, grantNew,
		compForeign, adminHuman, grantForeign)

	// Parity check: Another Me created by admin (created_by_actor_id != represented_human_actor_id)
	// must be visible in ListTenantAgentsForAccount and exportable by ownerHuman.
	amActorID := idgen.New("actor")
	amMgmtID := idgen.New("agent")
	mustExec(`INSERT INTO actors (id, tenant_id, kind, display_name) VALUES ($1, $2, 'agent', 'Linger')`, amActorID, tenantID)
	mustExec(`
		INSERT INTO agent_registrations (
			actor_id, tenant_id, agent_management_id, status, description, instructions,
			runtime_model, computer_id, local_runtime_type, workspace_grant_id,
			created_by_actor_id, visibility_scope, agent_type, represented_human_actor_id, receives_all_messages
		) VALUES (
			$1, $2, $3, 'active', 'Admin provisioned Another Me', '# Another Me\nOriginal instructions',
			'claude-sonnet-4-5', $4, 'claude', $5,
			$6, 'sponsor', 'anotherme', $7, true
		)`, amActorID, tenantID, amMgmtID, compOld, grantOld, adminHuman, ownerHuman)

	listedAgents, err := queries.ListTenantAgentsForAccount(ctx, store.ListTenantAgentsForAccountParams{
		TenantID:  tenantID,
		AccountID: ownerAccount,
		PageLimit: 50,
	})
	if err != nil {
		t.Fatalf("ListTenantAgentsForAccount: %v", err)
	}
	foundProvisionedAM := false
	for _, row := range listedAgents {
		if row.ActorID == amActorID {
			foundProvisionedAM = true
			break
		}
	}
	if !foundProvisionedAM {
		t.Fatalf("expected admin-provisioned Another Me %s in ListTenantAgentsForAccount for represented human", amActorID)
	}

	// Create existing General Agent on compOld with follows_another_me_runtime=true and a pending deferred switch.
	genDesc := "Initial release engineer"
	genType := httpapi.CreatableAgentTypeGeneral
	genVis := httpapi.AgentVisibilityScopeSponsor
	oldRuntimeCfg, err := buildValidatedRuntimeConfig(compOld, grantOld, "claude", "claude-sonnet-4-5", "medium")
	if err != nil {
		t.Fatalf("buildValidatedRuntimeConfig: %v", err)
	}
	regRes, err := agentsSvc.ExecuteTenantAgentRegistration(ctx, ownerAccount, tenantID, httpapi.TenantAgentCreateRequest{
		Name:            "Release Engineer",
		Description:     &genDesc,
		Instructions:    "# Release Engineer\nOld prompt.",
		AgentType:       &genType,
		VisibilityScope: &genVis,
		Runtime:         agentregistry.AgentRuntimeCreateConfig(oldRuntimeCfg),
	}, "")
	if err != nil {
		t.Fatalf("create Release Engineer: %v", err)
	}
	var createdGen httpapi.TenantAgent
	if err := json.Unmarshal(regRes.Body, &createdGen); err != nil {
		t.Fatalf("decode created General Agent: %v", err)
	}
	genActorID := createdGen.Actor.Id
	mustExec(`UPDATE agent_registrations
		SET follows_another_me_runtime = true,
		    pending_runtime_type = 'claude',
		    pending_runtime_model = 'claude-opus-4-6'
		WHERE actor_id = $1 AND tenant_id = $2`, genActorID, tenantID)

	var beforeConfigRev, beforeRuntimeRev, beforeAssignRev int64
	var genMgmtID string
	if err := pool.QueryRow(ctx, `
		SELECT agent_management_id, configuration_revision, runtime_configuration_revision, assignment_revision
		FROM agent_registrations
		WHERE actor_id = $1 AND tenant_id = $2`, genActorID, tenantID).Scan(&genMgmtID, &beforeConfigRev, &beforeRuntimeRev, &beforeAssignRev); err != nil {
		t.Fatalf("read initial revisions: %v", err)
	}

	// Build a single-Agent package to overwrite Release Engineer.
	pkgRes, err := BuildArchive(ExportSource{
		ExportedAt:              time.Now().UTC().Truncate(time.Second),
		Name:                    "Release Engineer",
		Description:             "Migrated release engineer",
		AgentType:               "general",
		VisibilityScope:         "workspace",
		InheritSharedMCPs:       true,
		FollowsAnotherMeRuntime: true,
		SoulMarkdown:            "# Release Engineer\nUpdated prompt on Linux node.",
	})
	if err != nil {
		t.Fatalf("BuildArchive: %v", err)
	}

	// Breakpoint 3a: Overwrite with explicit target computer/grant/runtime/model/effort updates all runtime columns & bumps revisions.
	overwriteOpts := DefaultImportOptions()
	overwriteOpts.ConflictPolicy = ConflictPolicyOverwrite
	overwriteOpts.ComputerID = compNew
	overwriteOpts.WorkspaceGrantID = grantNew
	overwriteOpts.RuntimeType = "codex"
	overwriteOpts.Model = "openai/gpt-5.4"
	overwriteOpts.ReasoningEffort = "high"

	notifiedBefore := len(mgmtSpy.snapshot())
	overOutcome, err := pkgSvc.ImportForSponsor(ctx, ownerAccount, tenantID, pkgRes.Archive, overwriteOpts)
	if err != nil {
		t.Fatalf("ImportForSponsor(overwrite with runtime override): %v", err)
	}
	if overOutcome.ImportedAgent == nil || overOutcome.ImportedAgent.Action != "overwritten" || overOutcome.ImportedAgent.ActorID != genActorID {
		t.Fatalf("unexpected overwrite outcome: %+v", overOutcome.ImportedAgent)
	}

	var gotComp, gotGrant, gotRT, gotModel, gotVis string
	var gotEffort, gotPendingRT, gotPendingModel pgtype.Text
	var gotFollows, gotInherit bool
	var afterConfigRev, afterRuntimeRev, afterAssignRev int64
	if err := pool.QueryRow(ctx, `
		SELECT COALESCE(computer_id, ''), COALESCE(workspace_grant_id, ''), COALESCE(local_runtime_type, ''),
		       runtime_model, runtime_reasoning_effort, follows_another_me_runtime,
		       visibility_scope, inherit_shared_mcps,
		       configuration_revision, runtime_configuration_revision, assignment_revision,
		       pending_runtime_type, pending_runtime_model
		FROM agent_registrations
		WHERE actor_id = $1 AND tenant_id = $2`, genActorID, tenantID).Scan(
		&gotComp, &gotGrant, &gotRT, &gotModel, &gotEffort, &gotFollows,
		&gotVis, &gotInherit, &afterConfigRev, &afterRuntimeRev, &afterAssignRev,
		&gotPendingRT, &gotPendingModel,
	); err != nil {
		t.Fatalf("query overwritten agent_registrations: %v", err)
	}
	if gotComp != compNew || gotGrant != grantNew || gotRT != "codex" || gotModel != "openai/gpt-5.4" ||
		!gotEffort.Valid || gotEffort.String != "high" || gotFollows {
		t.Fatalf("overwrite did not persist runtime override: comp=%q grant=%q rt=%q model=%q effort=%+v follows=%v",
			gotComp, gotGrant, gotRT, gotModel, gotEffort, gotFollows)
	}
	if gotVis != "workspace" || !gotInherit {
		t.Fatalf("overwrite profile fields mismatch: vis=%q inherit=%v", gotVis, gotInherit)
	}
	if afterConfigRev != beforeConfigRev+1 || afterRuntimeRev != afterConfigRev || afterAssignRev != beforeAssignRev+1 {
		t.Fatalf("revisions did not advance on reassignment: config %d->%d runtime %d->%d assign %d->%d",
			beforeConfigRev, afterConfigRev, beforeRuntimeRev, afterRuntimeRev, beforeAssignRev, afterAssignRev)
	}
	if gotPendingRT.Valid || gotPendingModel.Valid {
		t.Fatalf("overwrite did not clear superseded pending runtime switch: rt=%+v model=%+v", gotPendingRT, gotPendingModel)
	}
	notifiedAfter := mgmtSpy.snapshot()[notifiedBefore:]
	if !slices.Contains(notifiedAfter, genMgmtID) {
		t.Fatalf("expected NotifyAgentRegistrationChanged for overwritten agent %s, got %+v", genMgmtID, notifiedAfter)
	}

	// Breakpoint 3b: Overwrite attempting to bind to another user's computer is rejected.
	foreignOpts := overwriteOpts
	foreignOpts.ComputerID = compForeign
	foreignOpts.WorkspaceGrantID = grantForeign
	if _, err := pkgSvc.ImportForSponsor(ctx, ownerAccount, tenantID, pkgRes.Archive, foreignOpts); !errors.Is(err, agentregistry.ErrAgentPlacementTargetUnavailable) {
		t.Fatalf("expected ErrAgentPlacementTargetUnavailable for foreign computer overwrite, got %v", err)
	}

	// Breakpoint 1: 0-Agent workspace-only bundle exports, dry-runs with len(Agents)==0, and imports cleanly.
	mustExec(`INSERT INTO proactive_guidelines (tenant_id, owner_actor_id, version, rules, deleted_rules, clues, change_note)
		VALUES ($1, $2, 1, '[{"id":"r_1074","text":"Verify cross-device backups","source":"user","created_at":"2026-12-01T00:00:00Z"}]'::jsonb, '[]'::jsonb, '[]'::jsonb, 'seed')`,
		tenantID, ownerHuman)
	wsOnlyBundle, err := pkgSvc.ExportBundleForSponsor(ctx, ownerAccount, tenantID, BundleExportOptions{
		IncludeAllAgents: false,
		IncludeMyRules:   true,
	})
	if err != nil {
		t.Fatalf("ExportBundleForSponsor(0-agent workspace): %v", err)
	}
	wsDryOpts := DefaultImportOptions()
	wsDryOpts.DryRun = true
	wsDryOutcome, err := pkgSvc.ImportForSponsor(ctx, ownerAccount, tenantID, wsOnlyBundle.Archive, wsDryOpts)
	if err != nil {
		t.Fatalf("ImportForSponsor(0-agent workspace dry-run): %v", err)
	}
	if wsDryOutcome.PackageKind != BundlePackageKind || len(wsDryOutcome.Agents) != 0 || wsDryOutcome.WorkspacePreview == nil || wsDryOutcome.WorkspacePreview.MyRulesCount != 1 {
		t.Fatalf("unexpected 0-agent workspace dry-run: kind=%q agents=%d ws=%+v", wsDryOutcome.PackageKind, len(wsDryOutcome.Agents), wsDryOutcome.WorkspacePreview)
	}
	wsConfirmOutcome, err := pkgSvc.ImportForSponsor(ctx, ownerAccount, tenantID, wsOnlyBundle.Archive, DefaultImportOptions())
	if err != nil {
		t.Fatalf("ImportForSponsor(0-agent workspace confirmed): %v", err)
	}
	if len(wsConfirmOutcome.Agents) != 0 || wsConfirmOutcome.WorkspaceImport == nil || wsConfirmOutcome.WorkspaceImport.MyRulesAction == "" {
		t.Fatalf("unexpected 0-agent workspace confirmed outcome: agents=%d ws=%+v", len(wsConfirmOutcome.Agents), wsConfirmOutcome.WorkspaceImport)
	}

	// Breakpoint 2: Offline target (no ready runtimes, no fallback) still allows overwrite on conflict while preserving existing runtime.
	mustExec(`UPDATE local_computers SET status = 'removed', removed_at = now() WHERE owner_actor_id = $1`, ownerHuman)
	mustExec(`UPDATE agent_registrations SET computer_id = NULL, workspace_grant_id = NULL, local_runtime_type = NULL WHERE actor_id IN ($1, $2)`, amActorID, genActorID)

	offlineOverwriteOpts := DefaultImportOptions()
	offlineOverwriteOpts.ConflictPolicy = ConflictPolicyOverwrite
	offlineOutcome, err := pkgSvc.ImportForSponsor(ctx, ownerAccount, tenantID, pkgRes.Archive, offlineOverwriteOpts)
	if err != nil {
		t.Fatalf("ImportForSponsor(offline overwrite): %v", err)
	}
	if offlineOutcome.ImportedAgent == nil || offlineOutcome.ImportedAgent.Action != "overwritten" {
		t.Fatalf("unexpected offline overwrite outcome: %+v", offlineOutcome.ImportedAgent)
	}
	// Verify rename (new agent) still fails with ErrRuntimeRequired when offline.
	if _, err := pkgSvc.ImportForSponsor(ctx, ownerAccount, tenantID, pkgRes.Archive, DefaultImportOptions()); !errors.Is(err, ErrRuntimeRequired) {
		t.Fatalf("expected ErrRuntimeRequired for offline rename import, got %v", err)
	}
}

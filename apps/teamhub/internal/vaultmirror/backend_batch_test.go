package vaultmirror

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/lookaround"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/mcpserver"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type fakeDBRows struct {
	pgx.Rows
	values [][]any
	index  int
}

func (r *fakeDBRows) Close()     {}
func (r *fakeDBRows) Err() error { return nil }
func (r *fakeDBRows) Next() bool { return r.index < len(r.values) }
func (r *fakeDBRows) Scan(dest ...any) error {
	row := r.values[r.index]
	if len(dest) != len(row) {
		return fmt.Errorf("fakeDBRows: got %d scan destinations for %d values", len(dest), len(row))
	}
	for i, value := range row {
		if value != nil {
			reflect.ValueOf(dest[i]).Elem().Set(reflect.ValueOf(value))
		}
	}
	r.index++
	return nil
}

type fakeMemoryArtifactStore struct {
	artifact.ObjectStore
	mu      sync.Mutex
	objects map[string][]byte
	opens   map[string]int
	onOpen  func(ctx context.Context, key string) (io.ReadCloser, error, bool)
}

func (s *fakeMemoryArtifactStore) Open(ctx context.Context, key string) (io.ReadCloser, error) {
	s.mu.Lock()
	if s.opens == nil {
		s.opens = make(map[string]int)
	}
	s.opens[key]++
	onOpen := s.onOpen
	data, ok := s.objects[key]
	s.mu.Unlock()
	if onOpen != nil {
		if rc, err, handled := onOpen(ctx, key); handled {
			return rc, err
		}
	}
	if !ok {
		return nil, errors.New("object not found: " + key)
	}
	return io.NopCloser(bytes.NewReader(data)), nil
}

type vaultMirrorFakeDB struct {
	mu           sync.Mutex
	queryCounts  map[string]int
	totalQueries int
	cancelOnCall string
	failOnQuery  string
	failOnCall   int
	failErr      error

	agents       map[string][]store.ListVaultMirrorOwnerAgentsRow // key: tenantID+"|"+ownerActorID
	memories     map[string][]store.AgentMemory                   // key: tenantID
	journals     map[string][]store.AgentMemoryJournalEntry       // key: tenantID
	latestRevs   map[string][]store.ListVaultMirrorAgentMemoryLatestRevisionTimesRow
	lookArounds  map[string][]store.ListVaultMirrorAgentLookAroundConfigsRow
	routines     map[string][]store.ListVaultMirrorAgentRoutinesRow // key: tenantID+"|"+ownerActorID
	sharedMCPs   map[string][]store.AgentMcpServer                  // key: tenantID
	ownedMCPs    map[string][]store.AgentMcpServer                  // key: tenantID
	connectors   map[string][]store.ListVaultMirrorAgentConnectorKeysRow
	webhooks     map[string][]store.ListVaultMirrorAgentWebhookNamesRow
	boundSkills  map[string][]store.ListVaultMirrorAgentBoundSkillsRow
	manifestFile map[string][]store.ListVaultMirrorSkillPackageFilesByManifestIDsRow // key: tenantID
}

func (db *vaultMirrorFakeDB) recordQuery(sql string) (string, int, error) {
	name := "unknown"
	if after, ok := strings.CutPrefix(sql, "-- name: "); ok {
		name, _, _ = strings.Cut(after, " ")
	}
	db.mu.Lock()
	defer db.mu.Unlock()
	if db.queryCounts == nil {
		db.queryCounts = make(map[string]int)
	}
	db.queryCounts[name]++
	callNum := db.queryCounts[name]
	db.totalQueries++
	if db.failOnQuery == name && db.failErr != nil && (db.failOnCall == 0 || db.failOnCall == callNum) {
		return name, callNum, db.failErr
	}
	return name, callNum, nil
}

func (db *vaultMirrorFakeDB) Exec(context.Context, string, ...any) (pgconn.CommandTag, error) {
	return pgconn.CommandTag{}, errors.New("unexpected Exec in CollectWorkspace")
}

func (db *vaultMirrorFakeDB) QueryRow(context.Context, string, ...any) pgx.Row {
	panic("unexpected QueryRow in batched CollectWorkspace")
}

func (db *vaultMirrorFakeDB) Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error) {
	name, _, failErr := db.recordQuery(sql)
	if failErr != nil {
		return nil, failErr
	}
	if db.cancelOnCall == name {
		return nil, context.Canceled
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}

	switch name {
	case "ListVaultMirrorOwnerAgents":
		tenantID, ownerActorID := args[0].(string), args[1].(string)
		src := db.agents[tenantID+"|"+ownerActorID]
		rows := make([][]any, 0, len(src))
		for _, r := range src {
			rows = append(rows, []any{
				r.ActorID, r.AgentManagementID, r.DisplayName, r.Description,
				r.Instructions, r.AgentType, r.Status, r.HelperPurpose,
				r.HelperRule, r.AvatarKey, r.ConfigurationRevision, r.InheritSharedMcps, r.UpdatedAt,
			})
		}
		return &fakeDBRows{values: rows}, nil

	case "ListVaultMirrorAgentMemories":
		tenantID, ids := args[0].(string), sliceToSet(args[1].([]string))
		rows := make([][]any, 0)
		for _, r := range db.memories[tenantID] {
			if ids[r.AgentID] {
				rows = append(rows, []any{r.AgentID, r.Revision, r.Document})
			}
		}
		return &fakeDBRows{values: rows}, nil

	case "ListVaultMirrorAgentMemoryJournalEntries":
		tenantID, ids := args[0].(string), sliceToSet(args[1].([]string))
		rows := make([][]any, 0)
		for _, r := range db.journals[tenantID] {
			if ids[r.AgentID] {
				rows = append(rows, []any{
					r.ID, r.AgentID, r.WorkItemID, r.MonthKey, r.EntryLine,
					r.OccurredAt, r.CreatedAt, r.EntrySource, r.EntryFingerprint,
				})
			}
		}
		return &fakeDBRows{values: rows}, nil

	case "ListVaultMirrorAgentMemoryLatestRevisionTimes":
		tenantID, ids := args[0].(string), sliceToSet(args[1].([]string))
		rows := make([][]any, 0)
		for _, r := range db.latestRevs[tenantID] {
			if ids[r.AgentID] {
				rows = append(rows, []any{r.AgentID, r.CreatedAt})
			}
		}
		return &fakeDBRows{values: rows}, nil

	case "ListVaultMirrorAgentLookAroundConfigs":
		tenantID, ids := args[0].(string), sliceToSet(args[1].([]string))
		rows := make([][]any, 0)
		for _, r := range db.lookArounds[tenantID] {
			if ids[r.AgentActorID] {
				rows = append(rows, []any{
					r.AgentActorID, r.Enabled, r.CadencePreset, r.IntervalHours, r.WeekdaysOnly,
					r.ActiveHoursStart, r.ActiveHoursEnd, r.Timezone, r.MaxDurationSec,
					r.MaxActiveSuggestions, r.FeaturedSuggestionsLimit, r.ScopeReposJson, r.ScopeChannelsJson,
				})
			}
		}
		return &fakeDBRows{values: rows}, nil

	case "ListVaultMirrorAgentRoutines":
		ownerActorID, tenantID, ids := args[0].(string), args[1].(string), sliceToSet(args[2].([]string))
		rows := make([][]any, 0)
		for _, r := range db.routines[tenantID+"|"+ownerActorID] {
			if ids[r.MentionActorID] || ids[r.TemplateAgentActorID] {
				rows = append(rows, []any{
					r.ID, r.RoomID, r.Name, r.CadenceKind, r.Timezone, r.CronExpression,
					r.Hour, r.Minute, r.Weekdays, r.IntervalMinutes, r.Instruction,
					r.ModelOverride, r.Enabled, r.HasPrecheck, r.MentionActorID, r.TemplateAgentActorID,
				})
			}
		}
		return &fakeDBRows{values: rows}, nil

	case "ListTenantSharedMCPServers":
		tenantID := args[0].(string)
		rows := make([][]any, 0)
		for _, r := range db.sharedMCPs[tenantID] {
			rows = append(rows, mcpRowValues(r))
		}
		return &fakeDBRows{values: rows}, nil

	case "ListVaultMirrorAgentOwnedMCPServers":
		tenantID, ids := args[0].(string), sliceToSet(args[1].([]string))
		rows := make([][]any, 0)
		for _, r := range db.ownedMCPs[tenantID] {
			if r.AgentActorID.Valid && ids[r.AgentActorID.String] {
				rows = append(rows, mcpRowValues(r))
			}
		}
		return &fakeDBRows{values: rows}, nil

	case "ListVaultMirrorAgentConnectorKeys":
		tenantID, ids := args[0].(string), sliceToSet(args[1].([]string))
		rows := make([][]any, 0)
		for _, r := range db.connectors[tenantID] {
			if ids[r.AgentActorID] {
				rows = append(rows, []any{r.AgentActorID, r.ConnectorKey})
			}
		}
		return &fakeDBRows{values: rows}, nil

	case "ListVaultMirrorAgentWebhookNames":
		tenantID, ids := args[0].(string), sliceToSet(args[1].([]string))
		rows := make([][]any, 0)
		for _, r := range db.webhooks[tenantID] {
			if ids[r.AgentActorID] {
				rows = append(rows, []any{r.AgentActorID, r.Name})
			}
		}
		return &fakeDBRows{values: rows}, nil

	case "ListVaultMirrorAgentBoundSkills":
		tenantID, ids := args[0].(string), sliceToSet(args[1].([]string))
		rows := make([][]any, 0)
		for _, r := range db.boundSkills[tenantID] {
			if ids[r.AgentActorID] {
				rows = append(rows, []any{
					r.AgentActorID, r.SkillID, r.ManifestVersion, r.Enabled, r.ManifestID, r.SkillName,
				})
			}
		}
		return &fakeDBRows{values: rows}, nil

	case "ListVaultMirrorSkillPackageFilesByManifestIDs":
		manifestIDs, tenantID := sliceToSet(args[0].([]string)), args[1].(string)
		rows := make([][]any, 0)
		for _, r := range db.manifestFile[tenantID] {
			if manifestIDs[r.ManifestID] {
				rows = append(rows, []any{r.ManifestID, r.Path, r.SizeBytes, r.ObjectKey})
			}
		}
		return &fakeDBRows{values: rows}, nil

	default:
		return nil, fmt.Errorf("unexpected SQL query %q in CollectWorkspace", name)
	}
}

func mcpRowValues(r store.AgentMcpServer) []any {
	return []any{
		r.McpServerID, r.TenantID, r.Scope, r.AgentActorID, r.Name, r.Transport,
		r.Url, r.Command, r.ArgsJson, r.HeadersCiphertext, r.EnvCiphertext,
		r.SecretMetadataJson, r.AllowedToolsJson, r.Enabled, r.CreatedByActorID,
		r.CreatedAt, r.UpdatedAt,
	}
}

func sliceToSet(items []string) map[string]bool {
	set := make(map[string]bool, len(items))
	for _, item := range items {
		set[item] = true
	}
	return set
}

func build20Agent10SkillFixture() (*vaultMirrorFakeDB, *fakeMemoryArtifactStore) {
	now := time.Date(2026, 12, 28, 2, 0, 0, 0, time.UTC)
	ts := pgtype.Timestamptz{Time: now, Valid: true}
	objects := &fakeMemoryArtifactStore{objects: make(map[string][]byte)}
	db := &vaultMirrorFakeDB{
		agents:       make(map[string][]store.ListVaultMirrorOwnerAgentsRow),
		memories:     make(map[string][]store.AgentMemory),
		journals:     make(map[string][]store.AgentMemoryJournalEntry),
		latestRevs:   make(map[string][]store.ListVaultMirrorAgentMemoryLatestRevisionTimesRow),
		lookArounds:  make(map[string][]store.ListVaultMirrorAgentLookAroundConfigsRow),
		routines:     make(map[string][]store.ListVaultMirrorAgentRoutinesRow),
		sharedMCPs:   make(map[string][]store.AgentMcpServer),
		ownedMCPs:    make(map[string][]store.AgentMcpServer),
		connectors:   make(map[string][]store.ListVaultMirrorAgentConnectorKeysRow),
		webhooks:     make(map[string][]store.ListVaultMirrorAgentWebhookNamesRow),
		boundSkills:  make(map[string][]store.ListVaultMirrorAgentBoundSkillsRow),
		manifestFile: make(map[string][]store.ListVaultMirrorSkillPackageFilesByManifestIDsRow),
	}

	// 10 shared sealed skill manifests (plus sensitive/invalid files that must be filtered).
	for s := range 10 {
		manifestID := fmt.Sprintf("man_%02d", s)
		skillBody := []byte(fmt.Sprintf("# Skill %02d\nInstructions.", s))
		objKey := fmt.Sprintf("skills/%s/SKILL.md", manifestID)
		objects.objects[objKey] = skillBody
		envKey := fmt.Sprintf("skills/%s/.env", manifestID)
		objects.objects[envKey] = []byte("SECRET_KEY=should_not_mirror")
		binKey := fmt.Sprintf("skills/%s/bin.dat", manifestID)
		objects.objects[binKey] = []byte{0xff, 0xfe, 0x00}
		db.manifestFile["ten_1"] = append(db.manifestFile["ten_1"],
			store.ListVaultMirrorSkillPackageFilesByManifestIDsRow{ManifestID: manifestID, Path: ".env", SizeBytes: int64(len(objects.objects[envKey])), ObjectKey: envKey},
			store.ListVaultMirrorSkillPackageFilesByManifestIDsRow{ManifestID: manifestID, Path: "SKILL.md", SizeBytes: int64(len(skillBody)), ObjectKey: objKey},
			store.ListVaultMirrorSkillPackageFilesByManifestIDsRow{ManifestID: manifestID, Path: "bin.dat", SizeBytes: int64(len(objects.objects[binKey])), ObjectKey: binKey},
		)
	}
	// Cross-tenant manifest that must never leak into ten_1.
	objects.objects["skills/man_other/SKILL.md"] = []byte("OTHER TENANT SECRET")
	db.manifestFile["ten_other"] = []store.ListVaultMirrorSkillPackageFilesByManifestIDsRow{
		{ManifestID: "man_other", Path: "SKILL.md", SizeBytes: int64(len("OTHER TENANT SECRET")), ObjectKey: "skills/man_other/SKILL.md"},
	}

	// Shared MCP server for ten_1 (and another for ten_other).
	db.sharedMCPs["ten_1"] = []store.AgentMcpServer{{
		McpServerID:        "mcp_shared_1",
		TenantID:           "ten_1",
		Scope:              "tenant_shared",
		Name:               "shared-docs",
		Transport:          "streamable_http",
		Url:                pgtype.Text{String: "https://mcp.example.com/shared", Valid: true},
		ArgsJson:           []byte(`[]`),
		AllowedToolsJson:   []byte(`["search"]`),
		SecretMetadataJson: []byte(`[{"key":"Authorization","kind":"header","masked_preview":"Bear****1234"}]`),
		HeadersCiphertext:  []byte("sealed"),
		Enabled:            true,
		CreatedAt:          ts,
		UpdatedAt:          ts,
	}}
	db.sharedMCPs["ten_other"] = []store.AgentMcpServer{{
		McpServerID: "mcp_other_tenant",
		TenantID:    "ten_other",
		Scope:       "tenant_shared",
		Name:        "other-tenant-mcp",
		Transport:   "streamable_http",
		Enabled:     true,
	}}

	// 20 agents for ten_1/owner_1:
	// - agent_00: active anotherme (custom LookAround, memory + journal + rev, routines, MCP, 10 skills)
	// - agent_01..17: active general (even indices have custom LookAround, odd use default; agent_02 has empty mgmt ID)
	// - agent_18: active general with 0 skills
	// - agent_19: archived general (must get Memory, Routines, Connectors, Webhooks, Skills; must NOT get LookAround or MCPs)
	for i := range 20 {
		actorID := fmt.Sprintf("act_%02d", i)
		mgmtID := fmt.Sprintf("am_%02d", i)
		agentType := "general"
		status := "active"
		if i == 0 {
			agentType = "anotherme"
		}
		if i == 2 {
			mgmtID = ""
		}
		if i == 19 {
			status = "archived"
		}
		db.agents["ten_1|owner_1"] = append(db.agents["ten_1|owner_1"], store.ListVaultMirrorOwnerAgentsRow{
			ActorID:               actorID,
			AgentManagementID:     mgmtID,
			DisplayName:           fmt.Sprintf("Agent %02d", i),
			Description:           fmt.Sprintf("Desc %02d", i),
			Instructions:          fmt.Sprintf("Instructions for %02d", i),
			AgentType:             agentType,
			Status:                status,
			ConfigurationRevision: int64(i + 1),
			InheritSharedMcps:     i%2 == 0,
			UpdatedAt:             ts,
		})
		if mgmtID != "" && i != 3 {
			// Leave agent_03 without an agent_memories row to test default empty memory parity.
			db.memories["ten_1"] = append(db.memories["ten_1"], store.AgentMemory{
				AgentID:  mgmtID,
				Revision: int64(i + 1),
				Document: []byte(fmt.Sprintf(`{"summary":"sum_%02d","memory":"mem_%02d"}`, i, i)),
			})
			db.journals["ten_1"] = append(db.journals["ten_1"], store.AgentMemoryJournalEntry{
				ID:         fmt.Sprintf("je_%02d", i),
				AgentID:    mgmtID,
				MonthKey:   "2026-12",
				EntryLine:  fmt.Sprintf("- Completed task %02d", i),
				OccurredAt: ts,
				CreatedAt:  ts,
			})
			db.latestRevs["ten_1"] = append(db.latestRevs["ten_1"], store.ListVaultMirrorAgentMemoryLatestRevisionTimesRow{
				AgentID:   mgmtID,
				CreatedAt: pgtype.Timestamptz{Time: now.Add(time.Duration(i) * time.Minute), Valid: true},
			})
		}
		if i%2 == 0 {
			db.lookArounds["ten_1"] = append(db.lookArounds["ten_1"], store.ListVaultMirrorAgentLookAroundConfigsRow{
				AgentActorID:             actorID,
				Enabled:                  true,
				CadencePreset:            "daily",
				IntervalHours:            24,
				WeekdaysOnly:             false,
				ActiveHoursStart:         9,
				ActiveHoursEnd:           17,
				Timezone:                 "Asia/Shanghai",
				MaxDurationSec:           300,
				MaxActiveSuggestions:     8,
				FeaturedSuggestionsLimit: 4,
				ScopeReposJson:           []byte(`["oldwinter/linger"]`),
				ScopeChannelsJson:        []byte(`["eng"]`),
			})
		}
		db.ownedMCPs["ten_1"] = append(db.ownedMCPs["ten_1"], store.AgentMcpServer{
			McpServerID:      fmt.Sprintf("mcp_agent_%02d", i),
			TenantID:         "ten_1",
			Scope:            "agent",
			AgentActorID:     pgtype.Text{String: actorID, Valid: true},
			Name:             fmt.Sprintf("tool-%02d", i),
			Transport:        "stdio",
			Command:          pgtype.Text{String: "npx", Valid: true},
			ArgsJson:         []byte(`["-y","mcp-tool"]`),
			AllowedToolsJson: []byte(`["run"]`),
			Enabled:          true,
			CreatedAt:        ts,
			UpdatedAt:        ts,
		})
		db.connectors["ten_1"] = append(db.connectors["ten_1"], store.ListVaultMirrorAgentConnectorKeysRow{
			AgentActorID: actorID,
			ConnectorKey: "github",
		})
		db.webhooks["ten_1"] = append(db.webhooks["ten_1"], store.ListVaultMirrorAgentWebhookNamesRow{
			AgentActorID: actorID,
			Name:         fmt.Sprintf("hook-%02d", i),
		})
		if i != 18 {
			for s := range 10 {
				db.boundSkills["ten_1"] = append(db.boundSkills["ten_1"], store.ListVaultMirrorAgentBoundSkillsRow{
					AgentActorID:    actorID,
					SkillID:         fmt.Sprintf("sk_%02d", s),
					ManifestVersion: "1.0.0",
					Enabled:         true,
					ManifestID:      fmt.Sprintf("man_%02d", s),
					SkillName:       fmt.Sprintf("skill-%02d", s),
				})
			}
			// Unsafe skill name must be filtered out before manifest file query.
			db.boundSkills["ten_1"] = append(db.boundSkills["ten_1"], store.ListVaultMirrorAgentBoundSkillsRow{
				AgentActorID:    actorID,
				SkillID:         "sk_bad",
				ManifestVersion: "1.0.0",
				Enabled:         true,
				ManifestID:      "man_bad",
				SkillName:       "../escape",
			})
		}
	}

	// Routines:
	// - rem_same: mention == template == act_00 (must appear ONCE for act_00)
	// - rem_cross: mention == act_01, template == act_12 (must appear ONCE for act_01 and ONCE for act_12, even across chunk boundaries!)
	db.routines["ten_1|owner_1"] = []store.ListVaultMirrorAgentRoutinesRow{
		{
			ID:                   "rem_same",
			RoomID:               "room_1",
			Name:                 "Morning Brief",
			CadenceKind:          "daily",
			Timezone:             "UTC",
			Hour:                 pgtype.Int4{Int32: 9, Valid: true},
			Minute:               pgtype.Int4{Int32: 0, Valid: true},
			Instruction:          "Summarize updates",
			Enabled:              true,
			HasPrecheck:          true,
			MentionActorID:       "act_00",
			TemplateAgentActorID: "act_00",
		},
		{
			ID:                   "rem_cross",
			RoomID:               "room_1",
			Name:                 "Cross Agent Routine",
			CadenceKind:          "weekly",
			Timezone:             "UTC",
			Hour:                 pgtype.Int4{Int32: 10, Valid: true},
			Minute:               pgtype.Int4{Int32: 30, Valid: true},
			Weekdays:             []string{"monday"},
			Instruction:          "Coordinate work",
			Enabled:              true,
			MentionActorID:       "act_01",
			TemplateAgentActorID: "act_12",
		},
	}

	// Seed cross-tenant data under ten_other that must NEVER appear in ten_1 snapshots.
	db.connectors["ten_other"] = []store.ListVaultMirrorAgentConnectorKeysRow{{AgentActorID: "act_00", ConnectorKey: "other_tenant_app"}}
	db.webhooks["ten_other"] = []store.ListVaultMirrorAgentWebhookNamesRow{{AgentActorID: "act_00", Name: "other_tenant_hook"}}

	return db, objects
}

func TestCollectWorkspace_ConstantQueryBudgetAndExactSnapshotParity(t *testing.T) {
	t.Parallel()

	db, objects := build20Agent10SkillFixture()
	backend := &pgAuthorityBackend{
		db:                db,
		artifacts:         objects,
		agentRuntimeState: &agentruntimestate.Service{},
		lookAround:        &lookaround.Service{},
		mcpServers:        &mcpserver.Service{},
	}

	owner := OwnerIdentity{TenantID: "ten_1", OwnerActorID: "owner_1", AccountID: "acc_1"}
	ws, err := backend.CollectWorkspace(context.Background(), owner)
	if err != nil {
		t.Fatalf("CollectWorkspace: %v", err)
	}

	// Constant O(1) SQL round-trips for 20 agents x 10 skills:
	// 1 owner agents + 3 memory + 1 lookaround + 1 routines + 2 MCPs + 1 connectors + 1 webhooks + 2 skills = 12!
	// (Previously 1 + 7*20 + 2*20*10 = 541+ sequential queries.)
	if db.totalQueries != 12 {
		t.Fatalf("total SQL queries for 20 agents x 10 skills = %d, want 12; breakdown=%v", db.totalQueries, db.queryCounts)
	}
	// Shared manifests deduplicated: 10 unique manifests * 1 valid file ("SKILL.md") + 10 binary/non-utf8 opens = 20 opens (NOT 19*10*2 = 380!).
	if opens := objects.opens["skills/man_00/SKILL.md"]; opens != 1 {
		t.Fatalf("expected shared skill manifest file opened once across 19 agents, got %d", opens)
	}

	if len(ws.Agents) != 20 {
		t.Fatalf("len(ws.Agents) = %d, want 20", len(ws.Agents))
	}

	// Verify agent_00 (anotherme, active, custom LookAround, memory + journal + rev, deduped routine, MCPs, 10 skills).
	a0 := ws.Agents[0]
	if a0.Agent.ActorID != "act_00" || !a0.HasMemory || a0.Memory.Summary != "sum_00" || a0.Memory.Revision != 1 || len(a0.Memory.JournalMonths) != 1 || a0.Memory.UpdatedAt == nil {
		t.Fatalf("unexpected agent_00 memory: %+v", a0)
	}
	if !a0.HasLookAround || !a0.LookAround.Enabled || a0.LookAround.CadencePreset != "daily" || !slices.Equal(a0.LookAround.ScopeRepos, []string{"oldwinter/linger"}) {
		t.Fatalf("unexpected agent_00 lookaround: %+v", a0.LookAround)
	}
	if len(a0.Routines) != 1 || a0.Routines[0].ID != "rem_same" {
		t.Fatalf("expected 1 deduped routine for agent_00, got %+v", a0.Routines)
	}
	if len(a0.MCPServers) != 1 || len(a0.SharedMCPServers) != 1 || !a0.SharedMCPServers[0].AuthConfigured || len(a0.SharedMCPServers[0].SecretPreviews) != 1 {
		t.Fatalf("unexpected agent_00 MCPs: owned=%+v shared=%+v", a0.MCPServers, a0.SharedMCPServers)
	}
	if !slices.Equal(a0.ConnectedApps, []string{"github"}) || !slices.Equal(a0.Webhooks, []string{"hook-00"}) {
		t.Fatalf("unexpected agent_00 connectors/webhooks (cross-tenant leak check): apps=%v hooks=%v", a0.ConnectedApps, a0.Webhooks)
	}
	if len(a0.Skills) != 10 {
		t.Fatalf("agent_00 skills = %d, want 10", len(a0.Skills))
	}
	if _, leakedEnv := a0.Skills[0].Files[".env"]; leakedEnv {
		t.Fatal("sensitive .env file must not appear in mirrored skill files")
	}
	if _, leakedBin := a0.Skills[0].Files["bin.dat"]; leakedBin {
		t.Fatal("non-UTF-8 file must not appear in mirrored skill files")
	}
	if got := string(a0.Skills[0].Files["SKILL.md"]); !strings.Contains(got, "# Skill 00") {
		t.Fatalf("unexpected skill file content: %q", got)
	}

	// agent_01 (active, odd index -> default LookAround, cross-agent routine via mention).
	a1 := ws.Agents[1]
	if !a1.HasLookAround || a1.LookAround.Enabled || a1.LookAround.CadencePreset != lookaround.DefaultCadencePreset {
		t.Fatalf("expected default LookAround for agent_01, got %+v", a1.LookAround)
	}
	if len(a1.Routines) != 1 || a1.Routines[0].ID != "rem_cross" {
		t.Fatalf("expected rem_cross on agent_01, got %+v", a1.Routines)
	}

	// agent_02 (empty AgentManagementID -> HasMemory == false).
	if ws.Agents[2].HasMemory {
		t.Fatalf("expected HasMemory=false when AgentManagementID is empty, got %+v", ws.Agents[2].Memory)
	}

	// agent_03 (no row in agent_memories -> HasMemory=true with empty revision 0 default).
	if !ws.Agents[3].HasMemory || ws.Agents[3].Memory.Revision != 0 || ws.Agents[3].Memory.Memory != "" {
		t.Fatalf("expected default empty memory for agent_03, got %+v", ws.Agents[3].Memory)
	}

	// agent_12 (cross-agent routine via template_agent_actor_id).
	if len(ws.Agents[12].Routines) != 1 || ws.Agents[12].Routines[0].ID != "rem_cross" {
		t.Fatalf("expected rem_cross on agent_12, got %+v", ws.Agents[12].Routines)
	}

	// agent_18 (0 bound skills).
	if len(ws.Agents[18].Skills) != 0 {
		t.Fatalf("expected 0 skills for agent_18, got %d", len(ws.Agents[18].Skills))
	}

	// agent_19 (archived: gets Memory/Routines/Connectors/Webhooks/Skills, must NOT get LookAround or MCPs).
	a19 := ws.Agents[19]
	if !a19.HasMemory || a19.HasLookAround || a19.MCPServers != nil || a19.SharedMCPServers != nil {
		t.Fatalf("archived agent_19 parity mismatch: hasMem=%v hasLA=%v ownedMCP=%v sharedMCP=%v", a19.HasMemory, a19.HasLookAround, a19.MCPServers, a19.SharedMCPServers)
	}
	if len(a19.Skills) != 10 {
		t.Fatalf("archived agent_19 skills = %d, want 10", len(a19.Skills))
	}

	// Verify multi-chunk execution produces byte-for-byte identical workspace snapshot!
	dbChunked, objectsChunked := build20Agent10SkillFixture()
	chunkedBackend := &pgAuthorityBackend{
		db:                dbChunked,
		batchChunkSize:    7, // splits 20 agents across 3 chunks (7+7+6) and 10 manifests across 2 chunks (7+3)
		artifacts:         objectsChunked,
		agentRuntimeState: &agentruntimestate.Service{},
		lookAround:        &lookaround.Service{},
		mcpServers:        &mcpserver.Service{},
	}
	wsChunked, err := chunkedBackend.CollectWorkspace(context.Background(), owner)
	if err != nil {
		t.Fatalf("chunked CollectWorkspace: %v", err)
	}
	if !reflect.DeepEqual(ws, wsChunked) {
		t.Fatal("chunked CollectWorkspace diverged from single-chunk CollectWorkspace")
	}
	// Shared tenant MCPs must STILL be fetched only once across all 3 chunks!
	if got := dbChunked.queryCounts["ListTenantSharedMCPServers"]; got != 1 {
		t.Fatalf("ListTenantSharedMCPServers called %d times across chunks, want 1", got)
	}
}

func TestCollectWorkspace_EmptyShortCircuitsAndCancellation(t *testing.T) {
	t.Parallel()

	t.Run("zero agents short-circuits after one query", func(t *testing.T) {
		t.Parallel()
		db := &vaultMirrorFakeDB{}
		backend := &pgAuthorityBackend{
			db:                db,
			artifacts:         &fakeMemoryArtifactStore{},
			agentRuntimeState: &agentruntimestate.Service{},
			lookAround:        &lookaround.Service{},
			mcpServers:        &mcpserver.Service{},
		}
		ws, err := backend.CollectWorkspace(context.Background(), OwnerIdentity{TenantID: "ten_empty", OwnerActorID: "owner_empty", AccountID: "acc_empty"})
		if err != nil {
			t.Fatalf("CollectWorkspace empty: %v", err)
		}
		if len(ws.Agents) != 0 {
			t.Fatalf("agents = %d, want 0", len(ws.Agents))
		}
		if db.totalQueries != 1 {
			t.Fatalf("totalQueries for 0 agents = %d, want 1; counts=%v", db.totalQueries, db.queryCounts)
		}
	})

	t.Run("zero skills skips skill package files query", func(t *testing.T) {
		t.Parallel()
		db := &vaultMirrorFakeDB{
			agents: map[string][]store.ListVaultMirrorOwnerAgentsRow{
				"ten_1|owner_1": {{ActorID: "act_1", AgentManagementID: "am_1", DisplayName: "Solo", AgentType: "general", Status: "active"}},
			},
		}
		backend := &pgAuthorityBackend{
			db:        db,
			artifacts: &fakeMemoryArtifactStore{},
		}
		ws, err := backend.CollectWorkspace(context.Background(), OwnerIdentity{TenantID: "ten_1", OwnerActorID: "owner_1", AccountID: "acc_1"})
		if err != nil {
			t.Fatalf("CollectWorkspace 0-skill: %v", err)
		}
		if len(ws.Agents) != 1 || len(ws.Agents[0].Skills) != 0 {
			t.Fatalf("unexpected 0-skill workspace: %+v", ws.Agents)
		}
		if got := db.queryCounts["ListVaultMirrorSkillPackageFilesByManifestIDs"]; got != 0 {
			t.Fatalf("ListVaultMirrorSkillPackageFilesByManifestIDs = %d, want 0 when no skills bound", got)
		}
	})

	t.Run("cancelled context aborts promptly", func(t *testing.T) {
		t.Parallel()
		db, objects := build20Agent10SkillFixture()
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		backend := &pgAuthorityBackend{db: db, artifacts: objects}
		if _, err := backend.CollectWorkspace(ctx, OwnerIdentity{TenantID: "ten_1", OwnerActorID: "owner_1", AccountID: "acc_1"}); !errors.Is(err, context.Canceled) {
			t.Fatalf("err = %v, want context.Canceled", err)
		}
		if db.totalQueries != 0 {
			t.Fatalf("expected 0 SQL queries on already-canceled ctx, got %d", db.totalQueries)
		}
	})
}

type testOwnerPGBackend struct {
	*pgAuthorityBackend
	owner            OwnerIdentity
	lookAroundWrites atomic.Int32
}

func (b *testOwnerPGBackend) ResolveOwner(_ context.Context, _, _ string) (OwnerIdentity, error) {
	return b.owner, nil
}

func (b *testOwnerPGBackend) UpdateLookAround(context.Context, OwnerIdentity, string, LookAroundMirrorDoc) error {
	b.lookAroundWrites.Add(1)
	return nil
}

func TestCollectWorkspace_ChunkFailurePropagatesAndAbortsSyncAndRestore(t *testing.T) {
	t.Parallel()

	owner := OwnerIdentity{TenantID: "ten_1", OwnerActorID: "owner_1", AccountID: "acc_1"}

	t.Run("chunk 2 failure across every batched query propagates error", func(t *testing.T) {
		t.Parallel()
		cases := []struct {
			query   string
			failNum int
		}{
			{query: "ListVaultMirrorAgentMemories", failNum: 2},
			{query: "ListVaultMirrorAgentMemoryJournalEntries", failNum: 2},
			{query: "ListVaultMirrorAgentMemoryLatestRevisionTimes", failNum: 2},
			{query: "ListVaultMirrorAgentLookAroundConfigs", failNum: 2},
			{query: "ListVaultMirrorAgentRoutines", failNum: 2},
			{query: "ListTenantSharedMCPServers", failNum: 1},
			{query: "ListVaultMirrorAgentOwnedMCPServers", failNum: 2},
			{query: "ListVaultMirrorAgentConnectorKeys", failNum: 2},
			{query: "ListVaultMirrorAgentWebhookNames", failNum: 2},
			{query: "ListVaultMirrorAgentBoundSkills", failNum: 2},
			{query: "ListVaultMirrorSkillPackageFilesByManifestIDs", failNum: 2},
		}
		for _, tc := range cases {
			t.Run(tc.query, func(t *testing.T) {
				t.Parallel()
				injected := fmt.Errorf("injected failure on %s call %d", tc.query, tc.failNum)
				db, objects := build20Agent10SkillFixture()
				db.failOnQuery = tc.query
				db.failOnCall = tc.failNum
				db.failErr = injected
				backend := &pgAuthorityBackend{
					db:                db,
					batchChunkSize:    7,
					artifacts:         objects,
					agentRuntimeState: &agentruntimestate.Service{},
					lookAround:        &lookaround.Service{},
					mcpServers:        &mcpserver.Service{},
				}
				_, err := backend.CollectWorkspace(context.Background(), owner)
				if !errors.Is(err, injected) {
					t.Fatalf("CollectWorkspace with failing %s call %d: err = %v, want %v", tc.query, tc.failNum, err, injected)
				}
			})
		}
	})

	t.Run("chunk 2 look around failure aborts sync and restore leaving disk and snapshots intact", func(t *testing.T) {
		t.Parallel()
		db, objects := build20Agent10SkillFixture()
		pgBackend := &pgAuthorityBackend{
			db:                db,
			batchChunkSize:    7,
			artifacts:         objects,
			agentRuntimeState: &agentruntimestate.Service{},
			lookAround:        &lookaround.Service{},
			mcpServers:        &mcpserver.Service{},
		}
		tb := &testOwnerPGBackend{pgAuthorityBackend: pgBackend, owner: owner}
		mirrorRoot := t.TempDir()
		recoveryRoot := t.TempDir()
		fixedNow := func() time.Time { return time.Date(2026, 12, 28, 3, 0, 0, 0, time.UTC) }
		svc := newWithBackend(tb, slog.New(slog.NewTextHandler(io.Discard, nil)), true, mirrorRoot, recoveryRoot, fixedNow)
		t.Cleanup(svc.Close)

		if _, err := svc.SyncNow(context.Background(), owner.AccountID, owner.TenantID); err != nil {
			t.Fatalf("initial SyncNow: %v", err)
		}
		snap, err := svc.CreateManualSnapshot(context.Background(), owner.AccountID, owner.TenantID, "healthy baseline", "")
		if err != nil {
			t.Fatalf("CreateManualSnapshot: %v", err)
		}

		// Locate mirrored look_around.yaml for act_00 (chunk 1) and record its intact bytes.
		ownerMirrorDir := svc.MirrorDirForOwner(owner.TenantID, owner.OwnerActorID)
		manifest, ok, err := ReadManifest(ownerMirrorDir)
		if err != nil || !ok {
			t.Fatalf("ReadManifest: ok=%v err=%v", ok, err)
		}
		act0Dir := manifest.AgentDirs["act_00"]
		if act0Dir == "" {
			t.Fatal("missing mirror directory for act_00")
		}
		lookAroundPath := filepath.Join(ownerMirrorDir, "agents", act0Dir, "look_around.yaml")
		beforeBytes, err := os.ReadFile(lookAroundPath)
		if err != nil {
			t.Fatalf("read initial look_around.yaml: %v", err)
		}
		if !strings.Contains(string(beforeBytes), "enabled: true") {
			t.Fatalf("expected enabled: true in baseline look_around.yaml, got:\n%s", beforeBytes)
		}

		// Inject failure on chunk 2 of Look Around queries (chunk 1 succeeds, chunk 2 fails).
		injected := errors.New("chunk 2 look around query failed")
		db.mu.Lock()
		db.queryCounts = make(map[string]int)
		db.failOnQuery = "ListVaultMirrorAgentLookAroundConfigs"
		db.failOnCall = 2
		db.failErr = injected
		db.mu.Unlock()

		if _, err := svc.SyncNow(context.Background(), owner.AccountID, owner.TenantID); !errors.Is(err, injected) {
			t.Fatalf("SyncNow on chunk 2 failure: err = %v, want %v", err, injected)
		}
		afterSyncBytes, err := os.ReadFile(lookAroundPath)
		if err != nil {
			t.Fatalf("read look_around.yaml after failed SyncNow: %v", err)
		}
		if !bytes.Equal(beforeBytes, afterSyncBytes) {
			t.Fatalf("failed SyncNow modified look_around.yaml on disk:\nbefore:\n%s\nafter:\n%s", beforeBytes, afterSyncBytes)
		}

		// Reset call counter so RestoreSnapshot hits the exact same chunk-2 failure.
		db.mu.Lock()
		db.queryCounts = make(map[string]int)
		db.mu.Unlock()

		if _, err := svc.RestoreSnapshot(context.Background(), owner.AccountID, owner.TenantID, snap.Summary.ID, nil, ""); !errors.Is(err, injected) {
			t.Fatalf("RestoreSnapshot on chunk 2 failure: err = %v, want %v", err, injected)
		}
		if got := tb.lookAroundWrites.Load(); got != 0 {
			t.Fatalf("RestoreSnapshot mutated LookAround %d times despite chunk 2 failure, want 0", got)
		}
		// Safety snapshot MUST NOT be written from a partial collection.
		page, err := svc.ListSnapshots(context.Background(), owner.AccountID, owner.TenantID, SnapshotListFilter{Limit: 10})
		if err != nil {
			t.Fatalf("ListSnapshots: %v", err)
		}
		if len(page.Items) != 1 || page.Items[0].ID != snap.Summary.ID {
			t.Fatalf("expected only baseline snapshot after aborted restore, got %+v", page.Items)
		}
		afterRestoreBytes, err := os.ReadFile(lookAroundPath)
		if err != nil {
			t.Fatalf("read look_around.yaml after aborted RestoreSnapshot: %v", err)
		}
		if !bytes.Equal(beforeBytes, afterRestoreBytes) {
			t.Fatalf("aborted RestoreSnapshot modified look_around.yaml on disk")
		}
	})
}

func TestSyncNow_ContextCancelDuringLastManifestPreservesDiskMirror(t *testing.T) {
	t.Parallel()

	owner := OwnerIdentity{TenantID: "ten_1", OwnerActorID: "owner_1", AccountID: "acc_1"}
	modes := []struct {
		name string
		mode string
	}{
		{name: "open cancels ctx and returns context.Canceled", mode: "cancel_ctx_err"},
		{name: "open cancels ctx and returns non-context error", mode: "cancel_non_ctx_err"},
		{name: "open cancels ctx and still returns file bytes", mode: "cancel_after_bytes"},
	}

	for _, tc := range modes {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			db, objects := build20Agent10SkillFixture()
			pgBackend := &pgAuthorityBackend{
				db:                db,
				artifacts:         objects,
				agentRuntimeState: &agentruntimestate.Service{},
				lookAround:        &lookaround.Service{},
				mcpServers:        &mcpserver.Service{},
			}
			tb := &testOwnerPGBackend{pgAuthorityBackend: pgBackend, owner: owner}
			svc := newWithBackend(tb, slog.New(slog.NewTextHandler(io.Discard, nil)), true, t.TempDir(), t.TempDir(), time.Now)
			t.Cleanup(svc.Close)

			if _, err := svc.SyncNow(context.Background(), owner.AccountID, owner.TenantID); err != nil {
				t.Fatalf("initial SyncNow: %v", err)
			}

			ownerMirrorDir := svc.MirrorDirForOwner(owner.TenantID, owner.OwnerActorID)
			manifest, ok, err := ReadManifest(ownerMirrorDir)
			if err != nil || !ok {
				t.Fatalf("ReadManifest: ok=%v err=%v", ok, err)
			}
			act0Dir := manifest.AgentDirs["act_00"]
			expectedSkillFiles := make(map[string][]byte, 10)
			for s := range 10 {
				p := filepath.Join(ownerMirrorDir, "agents", act0Dir, "skills", fmt.Sprintf("skill-%02d", s), "SKILL.md")
				raw, readErr := os.ReadFile(p)
				if readErr != nil {
					t.Fatalf("baseline skill file %s missing: %v", p, readErr)
				}
				expectedSkillFiles[p] = raw
			}

			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			objects.mu.Lock()
			objects.onOpen = func(_ context.Context, key string) (io.ReadCloser, error, bool) {
				if key != "skills/man_09/SKILL.md" {
					return nil, nil, false
				}
				cancel()
				switch tc.mode {
				case "cancel_ctx_err":
					return nil, context.Canceled, true
				case "cancel_non_ctx_err":
					return nil, errors.New("stream closed"), true
				case "cancel_after_bytes":
					return io.NopCloser(bytes.NewReader(objects.objects[key])), nil, true
				default:
					return nil, nil, false
				}
			}
			objects.mu.Unlock()

			_, err = svc.SyncNow(ctx, owner.AccountID, owner.TenantID)
			if !errors.Is(err, context.Canceled) {
				t.Fatalf("SyncNow after mid-manifest cancel = %v, want context.Canceled", err)
			}

			// Every previously mirrored skill file must remain untouched on disk (SyncToDisk must NOT delete them).
			for p, want := range expectedSkillFiles {
				got, readErr := os.ReadFile(p)
				if readErr != nil {
					t.Fatalf("canceled SyncNow deleted mirrored skill file %s: %v", p, readErr)
				}
				if !bytes.Equal(got, want) {
					t.Fatalf("canceled SyncNow altered mirrored skill file %s", p)
				}
			}
		})
	}
}

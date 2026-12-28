package agentregistry

import (
	"context"
	"errors"
	"fmt"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type batchTestRows struct {
	pgx.Rows
	values [][]any
	index  int
	err    error
}

func (r *batchTestRows) Close()     {}
func (r *batchTestRows) Err() error { return r.err }
func (r *batchTestRows) Next() bool { return r.index < len(r.values) }
func (r *batchTestRows) Scan(dest ...any) error {
	row := r.values[r.index]
	if len(dest) != len(row) {
		return fmt.Errorf("batchTestRows: got %d destinations for %d values", len(dest), len(row))
	}
	for i, val := range row {
		if val != nil {
			reflect.ValueOf(dest[i]).Elem().Set(reflect.ValueOf(val))
		}
	}
	r.index++
	return nil
}

type batchTestFakeDB struct {
	mu               sync.Mutex
	queryCounts      map[string]int
	chunkSizes       map[string][]int
	failOnQuery      string
	failOnCall       int
	failErr          error
	computers        []store.RuntimeLocalComputer
	modelSnapshots   map[string][]byte
	helpers          []store.ListSponsorActiveHelpersForIntakeRow
	knowledgeTitles  map[string][]string // tenantID+"|"+actorID -> titles (already ordered)
	healthStatusRows []store.ListComputerAgentModelStatusesRow
	seenTenants      []string
	seenLimits       []int32
}

func (db *batchTestFakeDB) record(sql string, chunkLen int) (string, error) {
	name := "unknown"
	if after, ok := strings.CutPrefix(sql, "-- name: "); ok {
		name, _, _ = strings.Cut(after, " ")
	}
	db.mu.Lock()
	defer db.mu.Unlock()
	if db.queryCounts == nil {
		db.queryCounts = make(map[string]int)
	}
	if db.chunkSizes == nil {
		db.chunkSizes = make(map[string][]int)
	}
	db.queryCounts[name]++
	if chunkLen >= 0 {
		db.chunkSizes[name] = append(db.chunkSizes[name], chunkLen)
	}
	if db.failOnQuery == name && db.failErr != nil && (db.failOnCall == 0 || db.queryCounts[name] == db.failOnCall) {
		return name, db.failErr
	}
	return name, nil
}

func (db *batchTestFakeDB) Exec(context.Context, string, ...any) (pgconn.CommandTag, error) {
	return pgconn.CommandTag{}, errors.New("unexpected Exec")
}

func (db *batchTestFakeDB) QueryRow(_ context.Context, sql string, _ ...any) pgx.Row {
	name, _ := db.record(sql, -1)
	panic("unexpected QueryRow: " + name)
}

func (db *batchTestFakeDB) Query(_ context.Context, sql string, args ...any) (pgx.Rows, error) {
	chunkLen := -1
	switch {
	case strings.Contains(sql, "-- name: ListLocalComputerModelSnapshotsByComputerIDs "):
		chunkLen = len(args[0].([]string))
	case strings.Contains(sql, "-- name: ListAgentKnowledgeSourceTitlesByAgents "):
		chunkLen = len(args[1].([]string))
	}
	name, err := db.record(sql, chunkLen)
	if err != nil {
		return nil, err
	}
	switch name {
	case "ListOwnedLocalComputers":
		rows := make([][]any, 0, len(db.computers))
		for _, c := range db.computers {
			rows = append(rows, []any{
				c.ComputerID, c.DisplayName, c.Status, c.CredentialGeneration, c.ActiveOperations,
				c.RuntimeInventory, c.WorkspaceGrants, c.RuntimeDiagnostics, c.LastSeenAt, c.RemovedAt,
				c.CreatedAt, c.UpdatedAt, c.DaemonID, c.DaemonPublicKey, c.DaemonIdentityVersion,
				c.Platform, c.DaemonVersion, c.RecommendedVersion, c.OwnerTenantID, c.OwnerActorID,
				c.PluginInventory,
			})
		}
		return &batchTestRows{values: rows}, nil
	case "ListLocalComputerModelSnapshotsByComputerIDs":
		ids := args[0].([]string)
		rows := make([][]any, 0, len(ids))
		for _, id := range ids {
			if snap, ok := db.modelSnapshots[id]; ok {
				rows = append(rows, []any{id, snap})
			}
		}
		return &batchTestRows{values: rows}, nil
	case "ListSponsorActiveHelpersForIntake":
		rows := make([][]any, 0, len(db.helpers))
		for _, h := range db.helpers {
			rows = append(rows, []any{
				h.ActorID, h.DisplayName, h.Description, h.HelperPurpose,
				h.HelperRule, h.AvatarKey, h.DirectRoomID, h.UpdatedAt,
			})
		}
		return &batchTestRows{values: rows}, nil
	case "ListAgentKnowledgeSourceTitlesByAgents":
		tenantID := args[0].(string)
		actorIDs := args[1].([]string)
		limit := args[2].(int32)
		db.mu.Lock()
		db.seenTenants = append(db.seenTenants, tenantID)
		db.seenLimits = append(db.seenLimits, limit)
		db.mu.Unlock()
		rows := make([][]any, 0)
		for _, actorID := range actorIDs {
			titles := db.knowledgeTitles[tenantID+"|"+actorID]
			if int(limit) < len(titles) {
				titles = titles[:limit]
			}
			for _, title := range titles {
				rows = append(rows, []any{actorID, title})
			}
		}
		return &batchTestRows{values: rows}, nil
	case "ListComputerAgentModelStatuses":
		rows := make([][]any, 0, len(db.healthStatusRows))
		for _, r := range db.healthStatusRows {
			rows = append(rows, []any{
				r.AgentManagementID, r.ActorID, r.DisplayName, r.AgentType,
				r.LocalRuntimeType, r.RuntimeModel, r.RuntimeReasoningEffort,
				r.ConfigurationRevision, r.FollowsAnotherMeRuntime,
				r.PendingRuntimeType, r.PendingRuntimeModel, r.PendingRuntimeReasoningEffort,
				r.Busy,
			})
		}
		return &batchTestRows{values: rows}, nil
	default:
		return nil, fmt.Errorf("unexpected Query %q", name)
	}
}

func makeOwnedComputerRow(id string, now time.Time) store.RuntimeLocalComputer {
	row := storedLocalComputer("online", now)
	row.ComputerID = id
	row.DisplayName = "Host " + id
	return row
}

func TestListOwnedLocalComputersBatchesModelSnapshotsAndChunks(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 28, 8, 0, 0, 0, time.UTC)

	t.Run("empty computers issues zero snapshot queries", func(t *testing.T) {
		db := &batchTestFakeDB{}
		got, err := listOwnedLocalComputers(t.Context(), store.New(db), "tenant_1", "owner_1", now)
		if err != nil {
			t.Fatalf("err = %v", err)
		}
		if len(got) != 0 {
			t.Fatalf("len = %d, want 0", len(got))
		}
		if db.queryCounts["ListOwnedLocalComputers"] != 1 || db.queryCounts["ListLocalComputerModelSnapshotsByComputerIDs"] != 0 {
			t.Fatalf("unexpected query counts: %+v", db.queryCounts)
		}
	})

	t.Run("multiple computers use one batched snapshot query and preserve order", func(t *testing.T) {
		db := &batchTestFakeDB{
			computers: []store.RuntimeLocalComputer{
				makeOwnedComputerRow("comp_b", now),
				makeOwnedComputerRow("comp_a", now),
				makeOwnedComputerRow("comp_c", now),
			},
			modelSnapshots: map[string][]byte{
				"comp_a": []byte(`{"available":true,"models":[{"id":"qwen-local","display_name":"Qwen Local","state":"loaded"}]}`),
			},
		}
		got, err := listOwnedLocalComputers(t.Context(), store.New(db), "tenant_1", "owner_1", now)
		if err != nil {
			t.Fatalf("err = %v", err)
		}
		if len(got) != 3 || got[0].ComputerId != "comp_b" || got[1].ComputerId != "comp_a" || got[2].ComputerId != "comp_c" {
			t.Fatalf("unexpected computer ordering: %+v", got)
		}
		if db.queryCounts["ListLocalComputerModelSnapshotsByComputerIDs"] != 1 || db.queryCounts["GetLocalComputerModelSnapshot"] != 0 {
			t.Fatalf("unexpected query counts: %+v", db.queryCounts)
		}
	})

	t.Run("over 500 computers chunks cleanly and propagates chunk-2 error", func(t *testing.T) {
		const total = localComputerModelSnapshotBatchSize + 5
		computers := make([]store.RuntimeLocalComputer, total)
		for i := range total {
			computers[i] = makeOwnedComputerRow(fmt.Sprintf("comp_%04d", i), now)
		}
		db := &batchTestFakeDB{computers: computers}
		got, err := listOwnedLocalComputers(t.Context(), store.New(db), "tenant_1", "owner_1", now)
		if err != nil || len(got) != total {
			t.Fatalf("len=%d err=%v, want %d nil", len(got), err, total)
		}
		wantChunks := []int{localComputerModelSnapshotBatchSize, 5}
		if !slices.Equal(db.chunkSizes["ListLocalComputerModelSnapshotsByComputerIDs"], wantChunks) {
			t.Fatalf("chunks=%v want=%v", db.chunkSizes["ListLocalComputerModelSnapshotsByComputerIDs"], wantChunks)
		}

		chunk2Err := errors.New("snapshot chunk 2 failed")
		dbErr := &batchTestFakeDB{
			computers:   computers,
			failOnQuery: "ListLocalComputerModelSnapshotsByComputerIDs",
			failOnCall:  2,
			failErr:     chunk2Err,
		}
		if _, err := listOwnedLocalComputers(t.Context(), store.New(dbErr), "tenant_1", "owner_1", now); !errors.Is(err, chunk2Err) {
			t.Fatalf("chunk-2 err=%v want=%v", err, chunk2Err)
		}
	})
}

func TestMatchSimilarHelpersBatchesKnowledgeSourcesAndChunks(t *testing.T) {
	t.Parallel()

	t.Run("empty helpers issues zero knowledge source queries", func(t *testing.T) {
		db := &batchTestFakeDB{}
		got, err := matchSimilarHelpersInTx(t.Context(), store.New(db), "tenant_1", "sponsor_1", "invoice billing", nil)
		if err != nil || len(got) != 0 {
			t.Fatalf("got=%v err=%v", got, err)
		}
		if db.queryCounts["ListSponsorActiveHelpersForIntake"] != 1 || db.queryCounts["ListAgentKnowledgeSourceTitlesByAgents"] != 0 {
			t.Fatalf("unexpected query counts: %+v", db.queryCounts)
		}
	})

	t.Run("batches knowledge titles in one query with tenant filter and per-agent limit 10", func(t *testing.T) {
		db := &batchTestFakeDB{
			helpers: []store.ListSponsorActiveHelpersForIntakeRow{
				{ActorID: "helper_1", DisplayName: "Ops Bot", Description: "General tasks"},
				{ActorID: "helper_2", DisplayName: "Invoice Helper", Description: "Handles finance"},
				{ActorID: "helper_3", DisplayName: "Archive Bot", Description: "Stores notes"},
			},
			knowledgeTitles: map[string][]string{
				"tenant_1|helper_1": {"Quarterly Invoice Reconciliation Guide"},
				"tenant_2|helper_3": {"Invoice Billing Playbook"}, // other tenant must not leak
			},
		}
		got, err := matchSimilarHelpersInTx(t.Context(), store.New(db), "tenant_1", "sponsor_1", "invoice reconciliation", nil)
		if err != nil {
			t.Fatalf("err = %v", err)
		}
		if db.queryCounts["ListAgentKnowledgeSourceTitlesByAgents"] != 1 || db.queryCounts["ListAgentKnowledgeSources"] != 0 {
			t.Fatalf("unexpected query counts: %+v", db.queryCounts)
		}
		if !slices.Equal(db.seenTenants, []string{"tenant_1"}) || !slices.Equal(db.seenLimits, []int32{helperIntakeKnowledgeSourceLimit}) {
			t.Fatalf("seenTenants=%v seenLimits=%v", db.seenTenants, db.seenLimits)
		}
		if len(got) != 2 {
			t.Fatalf("len(matches) = %d, want 2: %+v", len(got), got)
		}
		if got[0].Helper.ActorId != "helper_2" || got[0].MatchReason != httpapi.HelperSimilarMatchReasonName {
			t.Fatalf("top match = %+v, want helper_2 by name", got[0])
		}
		if got[1].Helper.ActorId != "helper_1" || got[1].MatchReason != httpapi.HelperSimilarMatchReasonKnowledge {
			t.Fatalf("second match = %+v, want helper_1 by knowledge", got[1])
		}
	})

	t.Run("over 500 helpers chunks cleanly and propagates chunk-2 error", func(t *testing.T) {
		const total = helperKnowledgeSourceBatchSize + 5
		helpers := make([]store.ListSponsorActiveHelpersForIntakeRow, total)
		for i := range total {
			helpers[i] = store.ListSponsorActiveHelpersForIntakeRow{
				ActorID:     fmt.Sprintf("helper_%04d", i),
				DisplayName: fmt.Sprintf("Helper %04d", i),
			}
		}
		db := &batchTestFakeDB{
			helpers: helpers,
			knowledgeTitles: map[string][]string{
				"tenant_1|helper_0504": {"Kubernetes Deployment Checklist"},
			},
		}
		got, err := matchSimilarHelpersInTx(t.Context(), store.New(db), "tenant_1", "sponsor_1", "kubernetes deployment", nil)
		if err != nil {
			t.Fatalf("err = %v", err)
		}
		if len(got) != 1 || got[0].Helper.ActorId != "helper_0504" {
			t.Fatalf("got = %+v, want helper_0504 from chunk 2", got)
		}
		wantChunks := []int{helperKnowledgeSourceBatchSize, 5}
		if !slices.Equal(db.chunkSizes["ListAgentKnowledgeSourceTitlesByAgents"], wantChunks) {
			t.Fatalf("chunks=%v want=%v", db.chunkSizes["ListAgentKnowledgeSourceTitlesByAgents"], wantChunks)
		}

		chunk2Err := errors.New("knowledge chunk 2 failed")
		dbErr := &batchTestFakeDB{
			helpers:     helpers,
			failOnQuery: "ListAgentKnowledgeSourceTitlesByAgents",
			failOnCall:  2,
			failErr:     chunk2Err,
		}
		if _, err := matchSimilarHelpersInTx(t.Context(), store.New(dbErr), "tenant_1", "sponsor_1", "kubernetes deployment", nil); !errors.Is(err, chunk2Err) {
			t.Fatalf("chunk-2 err=%v want=%v", err, chunk2Err)
		}
	})
}

func TestListComputerAgentsForHealthUsesSingleQueryWithConfigRevision(t *testing.T) {
	t.Parallel()
	db := &batchTestFakeDB{
		healthStatusRows: []store.ListComputerAgentModelStatusesRow{
			{
				AgentManagementID:             "mgmt_1",
				ActorID:                       "actor_1",
				DisplayName:                   "Another Me",
				AgentType:                     "anotherme",
				LocalRuntimeType:              "pi",
				RuntimeModel:                  "localmodels-lib-qwen",
				RuntimeReasoningEffort:        pgtype.Text{String: "medium", Valid: true},
				ConfigurationRevision:         7,
				Busy:                          true,
				PendingRuntimeType:            pgtype.Text{String: "codex", Valid: true},
				PendingRuntimeModel:           pgtype.Text{String: "gpt-5", Valid: true},
				PendingRuntimeReasoningEffort: pgtype.Text{String: "high", Valid: true},
			},
			{
				AgentManagementID:     "mgmt_2",
				ActorID:               "actor_2",
				DisplayName:           "Code Reviewer",
				AgentType:             "general",
				LocalRuntimeType:      "claude",
				RuntimeModel:          "claude-sonnet",
				ConfigurationRevision: 12,
				Busy:                  false,
			},
		},
	}
	svc := &Service{queries: store.New(db)}
	items, err := svc.ListComputerAgentsForHealth(t.Context(), "tenant_1", "owner_1", "comp_1")
	if err != nil {
		t.Fatalf("err = %v", err)
	}
	if db.queryCounts["ListComputerAgentModelStatuses"] != 1 {
		t.Fatalf("ListComputerAgentModelStatuses calls = %d, want 1", db.queryCounts["ListComputerAgentModelStatuses"])
	}
	if db.queryCounts["GetAgentRegistrationByActor"] != 0 {
		t.Fatalf("GetAgentRegistrationByActor calls = %d, want 0", db.queryCounts["GetAgentRegistrationByActor"])
	}
	if len(items) != 2 {
		t.Fatalf("len(items) = %d, want 2", len(items))
	}
	if items[0].ActorID != "actor_1" || items[0].ConfigurationRevision != 7 || !items[0].Busy || items[0].PendingSwitch == nil || items[0].PendingSwitch.Model != "gpt-5" {
		t.Fatalf("unexpected item[0]: %+v", items[0])
	}
	if items[1].ActorID != "actor_2" || items[1].ConfigurationRevision != 12 || items[1].Busy || items[1].PendingSwitch != nil {
		t.Fatalf("unexpected item[1]: %+v", items[1])
	}
}

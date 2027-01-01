package workitem

import (
	"context"
	"errors"
	"go/ast"
	"go/parser"
	"go/token"
	"reflect"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type spyVisibleTimelineBatchLoader struct {
	spyTimelineBatchLoader

	mu              sync.Mutex
	visibilityCalls atomic.Int64
	lastTenantID    string
	lastQueriedIDs  []string
	lastViewer      store.Actor
	visibleIDs      map[string]struct{}
	visibilityErr   error
}

func (s *spyVisibleTimelineBatchLoader) ListVisibleWorkItemIDs(
	_ context.Context,
	tenantID string,
	workItemIDs []string,
	viewer store.Actor,
) (map[string]struct{}, error) {
	s.visibilityCalls.Add(1)
	s.mu.Lock()
	s.lastTenantID = tenantID
	s.lastQueriedIDs = append([]string(nil), workItemIDs...)
	s.lastViewer = viewer
	s.mu.Unlock()
	if s.visibilityErr != nil {
		return nil, s.visibilityErr
	}
	out := make(map[string]struct{}, len(workItemIDs))
	for _, id := range workItemIDs {
		if _, ok := s.visibleIDs[id]; ok {
			out[id] = struct{}{}
		}
	}
	return out, nil
}

func TestAssembleTimelineEntriesForViewerFiltersBlockingChildrenInSingleBatch(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 30, 6, 0, 0, 0, time.UTC)
	ts := pgtype.Timestamptz{Time: now, Valid: true}

	for _, viewer := range []store.Actor{
		{ID: "actor_bob", TenantID: "tenant_1", Kind: "human"},
		{ID: "actor_agent", TenantID: "tenant_1", Kind: "agent"},
	} {
		t.Run(viewer.Kind, func(t *testing.T) {
			t.Parallel()

			loader := &spyVisibleTimelineBatchLoader{
				spyTimelineBatchLoader: spyTimelineBatchLoader{
					comments: map[string]store.WorkItemComment{},
					activities: map[string]store.WorkItemActivity{
						"act_all_hidden": {
							ID: "act_all_hidden", WorkItemID: "wi_parent", TenantID: "tenant_1",
							Kind: "state_transitioned", ActorID: "actor_alice", OccurredAt: ts,
							Details: []byte(`{"force":true,"force_reason":"r1","blocking_child_work_item_ids":["wi_priv_1","wi_priv_2"],"redacted_blocking_child_count":2}`),
						},
						"act_mixed": {
							ID: "act_mixed", WorkItemID: "wi_parent", TenantID: "tenant_1",
							Kind: "state_transitioned", ActorID: "actor_alice", OccurredAt: ts,
							Details: []byte(`{"force":true,"force_reason":"r2","blocking_child_work_item_ids":["wi_vis_1","wi_priv_2"]}`),
						},
						"act_all_visible": {
							ID: "act_all_visible", WorkItemID: "wi_parent", TenantID: "tenant_1",
							Kind: "state_transitioned", ActorID: "actor_alice", OccurredAt: ts,
							Details: []byte(`{"force":true,"force_reason":"r3","blocking_child_work_item_ids":["wi_vis_1","wi_vis_2"]}`),
						},
						"act_plain": {
							ID: "act_plain", WorkItemID: "wi_parent", TenantID: "tenant_1",
							Kind: "metadata_updated", ActorID: "actor_alice", OccurredAt: ts,
							Details: []byte(`{"step":1}`),
						},
					},
					actors: map[string]store.Actor{
						"actor_alice": {ID: "actor_alice", TenantID: "tenant_1", Kind: "human", DisplayName: "Alice"},
					},
				},
				visibleIDs: map[string]struct{}{
					"wi_vis_1": {},
					"wi_vis_2": {},
				},
			}
			refs := []store.ListWorkItemTimelineRefsRow{
				{EntryType: "activity", EntryID: "act_all_hidden", OccurredAt: ts},
				{EntryType: "activity", EntryID: "act_mixed", OccurredAt: ts},
				{EntryType: "activity", EntryID: "act_all_visible", OccurredAt: ts},
				{EntryType: "activity", EntryID: "act_plain", OccurredAt: ts},
			}

			entries, err := assembleTimelineEntriesForViewer(context.Background(), loader, "tenant_1", "wi_parent", refs, viewer)
			if err != nil {
				t.Fatalf("assembleTimelineEntriesForViewer: %v", err)
			}
			if got := loader.visibilityCalls.Load(); got != 1 {
				t.Fatalf("visibility batch queries = %d, want 1", got)
			}
			wantQueried := []string{"wi_priv_1", "wi_priv_2", "wi_vis_1", "wi_vis_2"}
			if !reflect.DeepEqual(loader.lastQueriedIDs, wantQueried) {
				t.Fatalf("queried IDs = %v, want %v", loader.lastQueriedIDs, wantQueried)
			}
			if loader.lastTenantID != "tenant_1" || loader.lastViewer != viewer {
				t.Fatalf("unexpected visibility query scope: tenant=%q viewer=%+v", loader.lastTenantID, loader.lastViewer)
			}

			// 1. All hidden: blocking_child_work_item_ids omitted, redacted count = 2 stored + 2 hidden = 4.
			allHidden := entries[0].Activity.Details
			if _, exists := allHidden[timelineBlockingChildIDsKey]; exists {
				t.Fatalf("act_all_hidden leaked blocking_child_work_item_ids: %+v", allHidden)
			}
			if got := allHidden[timelineRedactedBlockingCountKey]; got != 4 {
				t.Fatalf("act_all_hidden redacted_blocking_child_count = %#v, want 4", got)
			}
			if allHidden["force"] != true || allHidden["force_reason"] != "r1" {
				t.Fatalf("act_all_hidden lost non-sensitive force fields: %+v", allHidden)
			}

			// 2. Mixed: only visible child ID kept, redacted count = 1.
			mixed := entries[1].Activity.Details
			if !reflect.DeepEqual(mixed[timelineBlockingChildIDsKey], []string{"wi_vis_1"}) {
				t.Fatalf("act_mixed blocking_child_work_item_ids = %#v, want [wi_vis_1]", mixed[timelineBlockingChildIDsKey])
			}
			if got := mixed[timelineRedactedBlockingCountKey]; got != 1 {
				t.Fatalf("act_mixed redacted_blocking_child_count = %#v, want 1", got)
			}

			// 3. All visible: IDs preserved intact, no redacted_blocking_child_count added.
			allVis := entries[2].Activity.Details
			if !reflect.DeepEqual(allVis[timelineBlockingChildIDsKey], []string{"wi_vis_1", "wi_vis_2"}) {
				t.Fatalf("act_all_visible blocking_child_work_item_ids = %#v, want [wi_vis_1 wi_vis_2]", allVis[timelineBlockingChildIDsKey])
			}
			if _, exists := allVis[timelineRedactedBlockingCountKey]; exists {
				t.Fatalf("act_all_visible unexpectedly set redacted_blocking_child_count: %+v", allVis)
			}

			// 4. Plain activity untouched.
			if got := entries[3].Activity.Details["step"]; got != float64(1) {
				t.Fatalf("act_plain details mutated: %+v", entries[3].Activity.Details)
			}
		})
	}
}

func TestAssembleTimelineEntriesForViewerSkipsVisibilityQueryWhenNotNeeded(t *testing.T) {
	t.Parallel()

	ts := pgtype.Timestamptz{Time: time.Date(2026, 12, 30, 6, 0, 0, 0, time.UTC), Valid: true}
	loader := &spyVisibleTimelineBatchLoader{
		spyTimelineBatchLoader: spyTimelineBatchLoader{
			comments: map[string]store.WorkItemComment{},
			activities: map[string]store.WorkItemActivity{
				"act_plain": {
					ID: "act_plain", WorkItemID: "wi_parent", TenantID: "tenant_1",
					Kind: "state_transitioned", ActorID: "actor_alice", OccurredAt: ts,
					Details: []byte(`{"force":true,"force_reason":"no children"}`),
				},
				"act_empty_list": {
					ID: "act_empty_list", WorkItemID: "wi_parent", TenantID: "tenant_1",
					Kind: "state_transitioned", ActorID: "actor_alice", OccurredAt: ts,
					Details: []byte(`{"force":true,"force_reason":"empty","blocking_child_work_item_ids":[]}`),
				},
			},
			actors: map[string]store.Actor{
				"actor_alice": {ID: "actor_alice", TenantID: "tenant_1", Kind: "human", DisplayName: "Alice"},
			},
		},
	}
	refs := []store.ListWorkItemTimelineRefsRow{
		{EntryType: "activity", EntryID: "act_plain", OccurredAt: ts},
		{EntryType: "activity", EntryID: "act_empty_list", OccurredAt: ts},
	}
	entries, err := assembleTimelineEntriesForViewer(
		context.Background(),
		loader,
		"tenant_1",
		"wi_parent",
		refs,
		store.Actor{ID: "actor_bob", TenantID: "tenant_1", Kind: "human"},
	)
	if err != nil {
		t.Fatalf("assembleTimelineEntriesForViewer: %v", err)
	}
	if got := loader.visibilityCalls.Load(); got != 0 {
		t.Fatalf("visibility queries = %d, want 0", got)
	}
	if _, exists := entries[1].Activity.Details[timelineBlockingChildIDsKey]; exists {
		t.Fatalf("empty blocking_child_work_item_ids should be omitted: %+v", entries[1].Activity.Details)
	}
	if _, exists := entries[1].Activity.Details[timelineRedactedBlockingCountKey]; exists {
		t.Fatalf("empty blocking_child_work_item_ids should not add redacted count: %+v", entries[1].Activity.Details)
	}
}

func TestAssembleTimelineEntriesForViewerFailsClosedAndClonesDetails(t *testing.T) {
	t.Parallel()

	ts := pgtype.Timestamptz{Time: time.Date(2026, 12, 30, 6, 0, 0, 0, time.UTC), Valid: true}
	loader := &spyVisibleTimelineBatchLoader{
		spyTimelineBatchLoader: spyTimelineBatchLoader{
			comments: map[string]store.WorkItemComment{},
			activities: map[string]store.WorkItemActivity{
				"act_force": {
					ID: "act_force", WorkItemID: "wi_parent", TenantID: "tenant_1",
					Kind: "state_transitioned", ActorID: "actor_alice", OccurredAt: ts,
					Details: []byte(`{"force":true,"force_reason":"urgent","blocking_child_work_item_ids":["wi_secret"]}`),
				},
			},
			actors: map[string]store.Actor{
				"actor_alice": {ID: "actor_alice", TenantID: "tenant_1", Kind: "human", DisplayName: "Alice"},
			},
		},
		visibleIDs: map[string]struct{}{"wi_secret": {}},
	}
	refs := []store.ListWorkItemTimelineRefsRow{
		{EntryType: "activity", EntryID: "act_force", OccurredAt: ts},
	}

	// Zero viewer via legacy assembleTimelineEntries wrapper must fail closed.
	entries, err := assembleTimelineEntries(context.Background(), loader, "tenant_1", "wi_parent", refs)
	if err != nil {
		t.Fatalf("assembleTimelineEntries: %v", err)
	}
	if loader.visibilityCalls.Load() != 0 {
		t.Fatalf("zero viewer should not query visibility; calls=%d", loader.visibilityCalls.Load())
	}
	if _, exists := entries[0].Activity.Details[timelineBlockingChildIDsKey]; exists {
		t.Fatalf("zero viewer leaked blocking_child_work_item_ids: %+v", entries[0].Activity.Details)
	}
	if got := entries[0].Activity.Details[timelineRedactedBlockingCountKey]; got != 1 {
		t.Fatalf("zero viewer redacted_blocking_child_count = %#v, want 1", got)
	}

	// Visibility query failure must abort the read (never return unfiltered IDs).
	wantErr := errors.New("visibility query failed")
	loader.visibilityErr = wantErr
	if _, err := assembleTimelineEntriesForViewer(
		context.Background(),
		loader,
		"tenant_1",
		"wi_parent",
		refs,
		store.Actor{ID: "actor_bob", TenantID: "tenant_1", Kind: "human"},
	); !errors.Is(err, wantErr) {
		t.Fatalf("visibility error = %v, want %v", err, wantErr)
	}

	// Immutability check: filtering clones Details and does not mutate input map or slice.
	origSlice := []any{"wi_vis", "wi_hidden"}
	origMap := map[string]any{
		"force":                     true,
		timelineBlockingChildIDsKey: origSlice,
	}
	filtered := filterActivityDetailsBlockingChildren(origMap, map[string]struct{}{"wi_vis": {}})
	if !reflect.DeepEqual(origMap[timelineBlockingChildIDsKey], []any{"wi_vis", "wi_hidden"}) {
		t.Fatalf("original details map/slice was mutated: %+v", origMap)
	}
	if _, exists := origMap[timelineRedactedBlockingCountKey]; exists {
		t.Fatalf("original details map gained redacted count: %+v", origMap)
	}
	if !reflect.DeepEqual(filtered[timelineBlockingChildIDsKey], []string{"wi_vis"}) || filtered[timelineRedactedBlockingCountKey] != 1 {
		t.Fatalf("unexpected filtered details: %+v", filtered)
	}
}

func TestTimelineVisibilityStructuralInvariants(t *testing.T) {
	t.Parallel()

	var svc Service
	if _, err := svc.ListTimelineForHuman(context.Background(), "acct_1", "wi_\x00bad", "", 10); !errors.Is(err, ErrInvalid) {
		t.Fatalf("ListTimelineForHuman NUL id err=%v, want ErrInvalid", err)
	}
	if _, err := svc.ListTimelineForAgent(context.Background(), "am_1", "wi_\x00bad", "", 10); !errors.Is(err, ErrInvalid) {
		t.Fatalf("ListTimelineForAgent NUL id err=%v, want ErrInvalid", err)
	}

	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, "timeline.go", nil, 0)
	if err != nil {
		t.Fatalf("parse timeline.go: %v", err)
	}
	var humanRoutesViewer, agentRoutesViewer, assembleFilters, loaderUsesCloseGuard bool
	for _, decl := range file.Decls {
		fn, ok := decl.(*ast.FuncDecl)
		if !ok || fn.Body == nil {
			continue
		}
		ast.Inspect(fn.Body, func(n ast.Node) bool {
			ident, ok := n.(*ast.Ident)
			if !ok {
				return true
			}
			switch {
			case fn.Name.Name == "ListTimelineForHuman" && ident.Name == "listTimelineForViewer":
				humanRoutesViewer = true
			case fn.Name.Name == "ListTimelineForAgent" && ident.Name == "listTimelineForViewer":
				agentRoutesViewer = true
			case fn.Name.Name == "assembleTimelineEntriesForViewer" && ident.Name == "filterTimelineEntriesBlockingChildren":
				assembleFilters = true
			case fn.Name.Name == "ListVisibleWorkItemIDs" && ident.Name == "visibleCloseGuardChildIDs":
				loaderUsesCloseGuard = true
			}
			return true
		})
	}
	if !humanRoutesViewer || !agentRoutesViewer || !assembleFilters || !loaderUsesCloseGuard {
		t.Fatalf("timeline visibility invariants failed: human=%v agent=%v assemble=%v loader=%v",
			humanRoutesViewer, agentRoutesViewer, assembleFilters, loaderUsesCloseGuard)
	}
}

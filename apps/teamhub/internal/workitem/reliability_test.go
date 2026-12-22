package workitem

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type spyTimelineBatchLoader struct {
	commentCalls  atomic.Int64
	activityCalls atomic.Int64
	actorCalls    atomic.Int64

	comments   map[string]store.WorkItemComment
	activities map[string]store.WorkItemActivity
	actors     map[string]store.Actor
}

func (s *spyTimelineBatchLoader) ListCommentsByIDs(_ context.Context, _ string, ids []string) ([]store.WorkItemComment, error) {
	s.commentCalls.Add(1)
	out := make([]store.WorkItemComment, 0, len(ids))
	for _, id := range ids {
		if rec, ok := s.comments[id]; ok {
			out = append(out, rec)
		}
	}
	return out, nil
}

func (s *spyTimelineBatchLoader) ListActivitiesByIDs(_ context.Context, _ string, ids []string) ([]store.WorkItemActivity, error) {
	s.activityCalls.Add(1)
	out := make([]store.WorkItemActivity, 0, len(ids))
	for _, id := range ids {
		if rec, ok := s.activities[id]; ok {
			out = append(out, rec)
		}
	}
	return out, nil
}

func (s *spyTimelineBatchLoader) ListActorsByIDs(_ context.Context, _ string, actorIDs []string) ([]store.Actor, error) {
	s.actorCalls.Add(1)
	out := make([]store.Actor, 0, len(actorIDs))
	for _, id := range actorIDs {
		if actor, ok := s.actors[id]; ok {
			out = append(out, actor)
		}
	}
	return out, nil
}

func TestListForHumanValidatesScopeFilter(t *testing.T) {
	svc := New(nil)
	if _, err := svc.ListForHuman(context.Background(), "acc_1", "ten_1", ListFilter{
		Limit: 20,
		Scope: "invalid_scope",
	}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid for unknown scope, got %v", err)
	}
}

func TestAssembleTimelineEntriesBatchesInConstantQueries(t *testing.T) {
	now := time.Date(2026, 12, 4, 10, 0, 0, 0, time.UTC)
	loader := &spyTimelineBatchLoader{
		comments:   map[string]store.WorkItemComment{},
		activities: map[string]store.WorkItemActivity{},
		actors:     map[string]store.Actor{},
	}
	for i := 0; i < 6; i++ {
		id := fmt.Sprintf("actor_%d", i)
		loader.actors[id] = store.Actor{
			ID: id, TenantID: "tenant_1", Kind: "human", DisplayName: fmt.Sprintf("User %d", i),
		}
	}

	const totalEntries = 60
	refs := make([]store.ListWorkItemTimelineRefsRow, 0, totalEntries)
	for i := 0; i < totalEntries; i++ {
		ts := pgtype.Timestamptz{Time: now.Add(time.Duration(i) * time.Second), Valid: true}
		actorID := fmt.Sprintf("actor_%d", i%6)
		if i%2 == 0 {
			id := fmt.Sprintf("comment_%02d", i)
			segs, _ := json.Marshal([]CommentSegment{{Type: "text", Content: fmt.Sprintf("body %d", i)}})
			loader.comments[id] = store.WorkItemComment{
				ID: id, WorkItemID: "wi_1", TenantID: "tenant_1", AuthorActorID: actorID,
				Body: fmt.Sprintf("body %d", i), Segments: segs, Version: 1,
				CreatedAt: ts, UpdatedAt: ts,
			}
			refs = append(refs, store.ListWorkItemTimelineRefsRow{EntryType: "comment", EntryID: id, OccurredAt: ts})
		} else {
			id := fmt.Sprintf("activity_%02d", i)
			loader.activities[id] = store.WorkItemActivity{
				ID: id, WorkItemID: "wi_1", TenantID: "tenant_1", Kind: "metadata_updated",
				ActorID: actorID, Details: []byte(`{"step":1}`), OccurredAt: ts,
			}
			refs = append(refs, store.ListWorkItemTimelineRefsRow{EntryType: "activity", EntryID: id, OccurredAt: ts})
		}
	}

	entries, err := assembleTimelineEntries(context.Background(), loader, "tenant_1", "wi_1", refs)
	if err != nil {
		t.Fatalf("assembleTimelineEntries failed: %v", err)
	}
	if len(entries) != totalEntries {
		t.Fatalf("len(entries) = %d, want %d", len(entries), totalEntries)
	}
	if loader.commentCalls.Load() != 1 {
		t.Fatalf("comment batch queries = %d, want 1", loader.commentCalls.Load())
	}
	if loader.activityCalls.Load() != 1 {
		t.Fatalf("activity batch queries = %d, want 1", loader.activityCalls.Load())
	}
	if loader.actorCalls.Load() != 1 {
		t.Fatalf("actor batch queries = %d, want 1", loader.actorCalls.Load())
	}
	for i, entry := range entries {
		wantType := "comment"
		if i%2 == 1 {
			wantType = "activity"
		}
		if entry.Type != wantType {
			t.Fatalf("entry[%d].Type = %q, want %q", i, entry.Type, wantType)
		}
		if wantType == "comment" {
			wantID := fmt.Sprintf("comment_%02d", i)
			if entry.Comment == nil || entry.Comment.ID != wantID || entry.Comment.Author.ID != fmt.Sprintf("actor_%d", i%6) {
				t.Fatalf("entry[%d].Comment = %+v", i, entry.Comment)
			}
		} else {
			wantID := fmt.Sprintf("activity_%02d", i)
			if entry.Activity == nil || entry.Activity.ID != wantID || entry.Activity.Actor.ID != fmt.Sprintf("actor_%d", i%6) {
				t.Fatalf("entry[%d].Activity = %+v", i, entry.Activity)
			}
		}
	}

	// Verify concurrent batch assembly is data-race free.
	var wg sync.WaitGroup
	for g := 0; g < 8; g++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			got, raceErr := assembleTimelineEntries(context.Background(), loader, "tenant_1", "wi_1", refs)
			if raceErr != nil || len(got) != totalEntries {
				t.Errorf("concurrent assembleTimelineEntries len=%d err=%v", len(got), raceErr)
			}
		}()
	}
	wg.Wait()
}

func TestAssembleTimelineEntriesSkipsUnusedBatchesAndValidatesErrors(t *testing.T) {
	loader := &spyTimelineBatchLoader{
		comments:   map[string]store.WorkItemComment{},
		activities: map[string]store.WorkItemActivity{},
		actors:     map[string]store.Actor{},
	}
	empty, err := assembleTimelineEntries(context.Background(), loader, "tenant_1", "wi_1", nil)
	if err != nil || len(empty) != 0 {
		t.Fatalf("empty timeline = (%v, %v)", empty, err)
	}
	if loader.commentCalls.Load() != 0 || loader.activityCalls.Load() != 0 || loader.actorCalls.Load() != 0 {
		t.Fatalf("expected 0 queries on empty timeline")
	}

	_, err = assembleTimelineEntries(context.Background(), loader, "tenant_1", "wi_1", []store.ListWorkItemTimelineRefsRow{
		{EntryType: "unknown", EntryID: "x"},
	})
	if err == nil {
		t.Fatal("expected error for unknown timeline entry type")
	}
}

func TestMutatingWorkItemHandlersEnforceLockDeliveryScopeOrdering(t *testing.T) {
	// Every mutating handler on an existing Work Item must call lockDeliveryScope
	// before calling document.Recompute* or append*Events so all transactions
	// lock Rooms -> Documents -> delivery Accounts in one deterministic order.
	requiredHandlers := map[string][]string{
		"commands.go":         {"UpdateForHuman", "TransitionForHuman", "SetArchivedForHuman"},
		"agent.go":            {"TransitionForAgent"},
		"relations.go":        {"PutAssignmentForHuman", "PutAccessGrantForHuman", "deleteActorRelationForHuman"},
		"comments.go":         {"createComment"},
		"comment_commands.go": {"updateComment", "deleteComment"},
	}

	fset := token.NewFileSet()
	for filename, funcs := range requiredHandlers {
		file, err := parser.ParseFile(fset, filename, nil, 0)
		if err != nil {
			t.Fatalf("parse %s: %v", filename, err)
		}
		decls := map[string]*ast.FuncDecl{}
		for _, decl := range file.Decls {
			if fn, ok := decl.(*ast.FuncDecl); ok {
				decls[fn.Name.Name] = fn
			}
		}
		for _, fnName := range funcs {
			fn, ok := decls[fnName]
			if !ok {
				t.Fatalf("%s missing expected handler %s", filename, fnName)
			}
			var lockPos token.Pos
			var firstPostLockPos token.Pos
			var firstPostLockName string
			ast.Inspect(fn.Body, func(n ast.Node) bool {
				call, ok := n.(*ast.CallExpr)
				if !ok {
					return true
				}
				switch fun := call.Fun.(type) {
				case *ast.Ident:
					if fun.Name == "lockDeliveryScope" && lockPos == token.NoPos {
						lockPos = call.Pos()
					}
					if (fun.Name == "itemCommandResult" || fun.Name == "appendChangedEvents" ||
						fun.Name == "appendActorRelationChangedRoomEvents" || fun.Name == "recomputeCommentReferenceAgentAccess") &&
						firstPostLockPos == token.NoPos {
						firstPostLockPos = call.Pos()
						firstPostLockName = fun.Name
					}
				case *ast.SelectorExpr:
					if pkg, ok := fun.X.(*ast.Ident); ok && pkg.Name == "document" &&
						(fun.Sel.Name == "RecomputeTaskActorAccess" || fun.Sel.Name == "RecomputeTaskAllActorAccess") &&
						firstPostLockPos == token.NoPos {
						firstPostLockPos = call.Pos()
						firstPostLockName = "document." + fun.Sel.Name
					}
				}
				return true
			})
			if lockPos == token.NoPos {
				t.Errorf("%s:%s does not call lockDeliveryScope", filename, fnName)
				continue
			}
			if firstPostLockPos != token.NoPos && lockPos > firstPostLockPos {
				t.Errorf("%s:%s calls lockDeliveryScope after %s (deadlock hazard)", filename, fnName, firstPostLockName)
			}
		}
	}
}

func TestCommentMutationsEmitChangedEventsAfterLockDeliveryScope(t *testing.T) {
	commentHandlers := map[string][]string{
		"comments.go":         {"createComment"},
		"comment_commands.go": {"updateComment", "deleteComment"},
	}

	fset := token.NewFileSet()
	for filename, funcs := range commentHandlers {
		file, err := parser.ParseFile(fset, filename, nil, 0)
		if err != nil {
			t.Fatalf("parse %s: %v", filename, err)
		}
		decls := map[string]*ast.FuncDecl{}
		for _, decl := range file.Decls {
			if fn, ok := decl.(*ast.FuncDecl); ok {
				decls[fn.Name.Name] = fn
			}
		}
		for _, fnName := range funcs {
			fn, ok := decls[fnName]
			if !ok {
				t.Fatalf("%s missing expected handler %s", filename, fnName)
			}
			var lockPos, changedEventPos token.Pos
			ast.Inspect(fn.Body, func(n ast.Node) bool {
				call, ok := n.(*ast.CallExpr)
				if !ok {
					return true
				}
				if fun, ok := call.Fun.(*ast.Ident); ok {
					if fun.Name == "lockDeliveryScope" && lockPos == token.NoPos {
						lockPos = call.Pos()
					}
					if fun.Name == "appendChangedEvents" && changedEventPos == token.NoPos {
						changedEventPos = call.Pos()
					}
				}
				return true
			})
			if lockPos == token.NoPos {
				t.Errorf("%s:%s does not call lockDeliveryScope", filename, fnName)
			}
			if changedEventPos == token.NoPos {
				t.Errorf("%s:%s does not call appendChangedEvents", filename, fnName)
			}
			if lockPos != token.NoPos && changedEventPos != token.NoPos && lockPos > changedEventPos {
				t.Errorf("%s:%s calls appendChangedEvents before lockDeliveryScope", filename, fnName)
			}
		}
	}
}

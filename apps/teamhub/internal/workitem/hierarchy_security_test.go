package workitem

import (
	"context"
	"errors"
	"go/ast"
	"go/parser"
	"go/token"
	"testing"
)

func TestWorkItemNULByteValidationRejectsInvalidInput(t *testing.T) {
	t.Parallel()

	if _, err := normalizeCreate(CreateInput{Kind: "issue", Title: "bad\x00wi"}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("normalizeCreate NUL title err=%v, want ErrInvalid", err)
	}
	if _, err := normalizeCreate(CreateInput{Kind: "issue", Title: "ok", Description: "bad\x00desc"}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("normalizeCreate NUL description err=%v, want ErrInvalid", err)
	}
	if _, err := normalizeCreate(CreateInput{Kind: "issue", Title: "ok", ParentWorkItemID: "wi_\x00parent"}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("normalizeCreate NUL parent err=%v, want ErrInvalid", err)
	}
	if _, err := normalizeCreate(CreateInput{
		Kind:         "issue",
		Title:        "ok",
		Deliverables: []Deliverable{{Kind: "report", Label: "bad\x00label"}},
	}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("normalizeCreate NUL deliverable err=%v, want ErrInvalid", err)
	}

	nulTitle := "bad\x00title"
	if _, err := normalizeUpdate(UpdateInput{ExpectedVersion: 1, Title: &nulTitle}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("normalizeUpdate NUL title err=%v, want ErrInvalid", err)
	}
	nulParent := "wi_\x00parent"
	if _, err := normalizeUpdate(UpdateInput{ExpectedVersion: 1, ParentWorkItemID: &nulParent}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("normalizeUpdate NUL parent err=%v, want ErrInvalid", err)
	}
	if _, err := normalizeTransition(TransitionInput{
		ExpectedVersion: 1,
		State:           "resolved",
		Force:           true,
		ForceReason:     "bad\x00reason",
	}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("normalizeTransition NUL force_reason err=%v, want ErrInvalid", err)
	}
	if _, _, _, err := normalizeComment(CommentInput{
		Body:     "bad\x00comment",
		Segments: []CommentSegment{{Type: "text", Content: "bad\x00comment"}},
	}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("normalizeComment NUL body err=%v, want ErrInvalid", err)
	}

	var svc Service
	if _, err := svc.GetForHuman(context.Background(), "acct_1", "wi_\x00id"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("GetForHuman NUL id err=%v, want ErrInvalid", err)
	}
	if _, err := svc.GetForAgent(context.Background(), "am_1", "wi_\x00id"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("GetForAgent NUL id err=%v, want ErrInvalid", err)
	}
	if _, err := svc.ListForAgent(context.Background(), "am_1", ListFilter{Limit: 10, ParentWorkItemID: "wi_\x00parent"}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("ListForAgent NUL parent filter err=%v, want ErrInvalid", err)
	}
}

func TestWorkItemHierarchyLockAndParentVisibilityInvariants(t *testing.T) {
	t.Parallel()

	fset := token.NewFileSet()
	// Verify validateParentWorkItemInTx uses GetWorkItemForAgent and GetWorkItemForHuman
	// instead of unauthenticated GetWorkItemParentRow (#1318).
	hierarchyFile, err := parser.ParseFile(fset, "hierarchy.go", nil, 0)
	if err != nil {
		t.Fatalf("parse hierarchy.go: %v", err)
	}
	var foundAgentAuth, foundHumanAuth, foundUnauthRow bool
	for _, decl := range hierarchyFile.Decls {
		fn, ok := decl.(*ast.FuncDecl)
		if !ok || fn.Name.Name != "validateParentWorkItemInTx" {
			continue
		}
		ast.Inspect(fn.Body, func(n ast.Node) bool {
			sel, ok := n.(*ast.SelectorExpr)
			if !ok {
				return true
			}
			switch sel.Sel.Name {
			case "GetWorkItemForAgent":
				foundAgentAuth = true
			case "GetWorkItemForHuman":
				foundHumanAuth = true
			case "GetWorkItemParentRow":
				foundUnauthRow = true
			}
			return true
		})
	}
	if !foundAgentAuth || !foundHumanAuth || foundUnauthRow {
		t.Fatalf("validateParentWorkItemInTx visibility auth mismatch: agent=%v human=%v unauthParentRow=%v",
			foundAgentAuth, foundHumanAuth, foundUnauthRow)
	}

	// Verify tenant hierarchy advisory lock is acquired BEFORE row FOR UPDATE locks (#1319).
	checkLockBeforeRowLock := func(filename, fnName, rowLockFn string) {
		t.Helper()
		file, parseErr := parser.ParseFile(fset, filename, nil, 0)
		if parseErr != nil {
			t.Fatalf("parse %s: %v", filename, parseErr)
		}
		var hierarchyLockPos, rowLockPos token.Pos
		for _, decl := range file.Decls {
			fn, ok := decl.(*ast.FuncDecl)
			if !ok || fn.Name.Name != fnName {
				continue
			}
			ast.Inspect(fn.Body, func(n ast.Node) bool {
				sel, ok := n.(*ast.SelectorExpr)
				if !ok {
					return true
				}
				if sel.Sel.Name == "LockWorkItemHierarchy" && hierarchyLockPos == token.NoPos {
					hierarchyLockPos = sel.Pos()
				}
				if sel.Sel.Name == rowLockFn && rowLockPos == token.NoPos {
					rowLockPos = sel.Pos()
				}
				return true
			})
		}
		if hierarchyLockPos == token.NoPos || rowLockPos == token.NoPos || hierarchyLockPos > rowLockPos {
			t.Fatalf("%s:%s must call LockWorkItemHierarchy before %s (hierarchyPos=%v rowPos=%v)",
				filename, fnName, rowLockFn, hierarchyLockPos, rowLockPos)
		}
	}
	checkLockBeforeRowLock("commands.go", "beginHumanItemCommandWithOptions", "GetWorkItemForHumanForUpdate")
	checkLockBeforeRowLock("comments.go", "beginAgentCommentCommandWithOptions", "GetWorkItemForAgentForUpdate")

	// Verify #3135 invariants:
	// 1. validateParentWorkItemInTx checks subtree max depth via GetWorkItemSubtreeMaxDepth (Vector D).
	// 2. loadHierarchySummaries uses visibility-filtered Human queries (Vector A).
	// 3. checkCloseGuardInTx filters unresolved children through visibleCloseGuardChildIDs (Vector B).
	var foundSubtreeCheck, foundHumanParents, foundHumanChildren bool
	for _, decl := range hierarchyFile.Decls {
		fn, ok := decl.(*ast.FuncDecl)
		if !ok {
			continue
		}
		ast.Inspect(fn.Body, func(n ast.Node) bool {
			sel, ok := n.(*ast.SelectorExpr)
			if !ok {
				return true
			}
			switch {
			case fn.Name.Name == "validateParentWorkItemInTx" && sel.Sel.Name == "GetWorkItemSubtreeMaxDepth":
				foundSubtreeCheck = true
			case fn.Name.Name == "loadHierarchySummaries" && sel.Sel.Name == "ListVisibleWorkItemSummariesByIDsForHuman":
				foundHumanParents = true
			case fn.Name.Name == "loadHierarchySummaries" && sel.Sel.Name == "ListVisibleChildWorkItemSummariesByParentsForHuman":
				foundHumanChildren = true
			}
			return true
		})
	}
	if !foundSubtreeCheck || !foundHumanParents || !foundHumanChildren {
		t.Fatalf("#3135 hierarchy invariants violated: subtree=%v humanParents=%v humanChildren=%v",
			foundSubtreeCheck, foundHumanParents, foundHumanChildren)
	}

	closeGuardFile, err := parser.ParseFile(fset, "close_guard.go", nil, 0)
	if err != nil {
		t.Fatalf("parse close_guard.go: %v", err)
	}
	var foundCloseGuardFilter bool
	for _, decl := range closeGuardFile.Decls {
		fn, ok := decl.(*ast.FuncDecl)
		if !ok || fn.Name.Name != "checkCloseGuardInTx" {
			continue
		}
		ast.Inspect(fn.Body, func(n ast.Node) bool {
			ident, ok := n.(*ast.Ident)
			if ok && ident.Name == "visibleCloseGuardChildIDs" {
				foundCloseGuardFilter = true
			}
			return true
		})
	}
	if !foundCloseGuardFilter {
		t.Fatalf("#3135 close_guard invariant violated: checkCloseGuardInTx must call visibleCloseGuardChildIDs")
	}
}

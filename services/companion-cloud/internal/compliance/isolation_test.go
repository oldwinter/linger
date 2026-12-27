package compliance

import (
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const expectedModulePath = "github.com/oldwinter/lingerx-companion-cloud"

var forbiddenImportSubstrings = []string{
	"simplexai-labs/linger",
	"apps/relay",
	"apps/teamhub",
	"apps/computer",
	"packages/secguard-go",
	"secguard-go",
	"contracts-go",
	"mobilegateway",
	"relaytransport",
}

var forbiddenRuntimeSymbols = []string{
	"TeamHub",
	"AgentRunner",
	"AgentService",
	"RoomService",
	"RoomDocument",
	"SystemPrompt",
	"PromptTemplate",
	"LLMClient",
	"ModelQueue",
	"RunnerGateway",
	"BuiltInSkill",
	"ChatCompletion",
}

func moduleRoot(t *testing.T) string {
	t.Helper()
	wd, err := os.Getwd()
	if err != nil {
		t.Fatalf("getwd: %v", err)
	}
	dir := wd
	for {
		if _, err := os.Stat(filepath.Join(dir, "go.mod")); err == nil {
			return dir
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			t.Fatalf("could not locate go.mod above %s", wd)
		}
		dir = parent
	}
}

func TestGoModCleanRoomIsolation(t *testing.T) {
	t.Parallel()
	root := moduleRoot(t)
	raw, err := os.ReadFile(filepath.Join(root, "go.mod"))
	if err != nil {
		t.Fatalf("read go.mod: %v", err)
	}
	lines := strings.Split(string(raw), "\n")
	var foundModule string
	for lineNum, line := range lines {
		trimmed := strings.TrimSpace(line)
		if idx := strings.Index(trimmed, "//"); idx >= 0 {
			trimmed = strings.TrimSpace(trimmed[:idx])
		}
		if trimmed == "" {
			continue
		}
		if strings.HasPrefix(trimmed, "module ") {
			foundModule = strings.TrimSpace(strings.TrimPrefix(trimmed, "module "))
		}
		lower := strings.ToLower(trimmed)
		for _, forbidden := range forbiddenImportSubstrings {
			if strings.Contains(lower, strings.ToLower(forbidden)) {
				t.Errorf("go.mod:%d contains forbidden upstream reference %q: %s", lineNum+1, forbidden, trimmed)
			}
		}
		if strings.HasPrefix(trimmed, "replace ") && strings.Contains(trimmed, "..") {
			t.Errorf("go.mod:%d contains forbidden relative replace directive: %s", lineNum+1, trimmed)
		}
	}
	if foundModule != expectedModulePath {
		t.Fatalf("go.mod module path = %q, want %q", foundModule, expectedModulePath)
	}
}

func TestASTZeroUpstreamImportsAndZeroLingerRuntimeSymbols(t *testing.T) {
	t.Parallel()
	root := moduleRoot(t)
	fset := token.NewFileSet()
	fileCount := 0

	err := filepath.WalkDir(root, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if d.IsDir() {
			if d.Name() == ".git" || d.Name() == "vendor" {
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(d.Name(), ".go") {
			return nil
		}
		rel, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		fileCount++

		parsed, err := parser.ParseFile(fset, path, nil, parser.ParseComments)
		if err != nil {
			t.Errorf("parse %s: %v", rel, err)
			return nil
		}

		// 1. Assert zero imports from upstream Linger modules across ALL Go files.
		for _, imp := range parsed.Imports {
			importPath := strings.Trim(imp.Path.Value, `"`)
			lower := strings.ToLower(importPath)
			for _, forbidden := range forbiddenImportSubstrings {
				if strings.Contains(lower, strings.ToLower(forbidden)) {
					pos := fset.Position(imp.Pos())
					t.Errorf("%s:%d imports forbidden upstream package %q", rel, pos.Line, importPath)
				}
			}
		}

		// Skip symbol scan on this compliance test file itself.
		if filepath.ToSlash(rel) == "internal/compliance/isolation_test.go" {
			return nil
		}

		// 2. Assert zero forbidden Linger runtime symbols in AST declarations or identifiers.
		ast.Inspect(parsed, func(n ast.Node) bool {
			ident, ok := n.(*ast.Ident)
			if !ok {
				return true
			}
			for _, sym := range forbiddenRuntimeSymbols {
				if strings.EqualFold(ident.Name, sym) || strings.Contains(ident.Name, sym) {
					pos := fset.Position(ident.Pos())
					t.Errorf("%s:%d declares or references forbidden Linger runtime symbol %q (matched %q)", rel, pos.Line, ident.Name, sym)
				}
			}
			return true
		})

		return nil
	})
	if err != nil {
		t.Fatalf("walk module root: %v", err)
	}
	if fileCount < 10 {
		t.Fatalf("expected at least 10 Go files scanned, got %d", fileCount)
	}
}

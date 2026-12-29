package app

import (
	"bytes"
	"go/ast"
	"go/parser"
	"go/token"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	testdb "github.com/simplexai-labs/linger/apps/teamhub/tests/testsupport/database"
)

var appPostgresSuite testdb.Suite

func TestMain(m *testing.M) {
	// Gin stores its mode in non-atomic package globals read by gin.New and
	// gin.CreateTestContext. Set it once before any parallel tests run so tests
	// never race on ginMode under `go test -race`.
	gin.SetMode(gin.TestMode)
	os.Exit(appPostgresSuite.Run(m))
}

func TestGinModeInitializedByTestMain(t *testing.T) {
	t.Parallel()

	if got := gin.Mode(); got != gin.TestMode {
		t.Fatalf("gin.Mode() = %q, want %q", got, gin.TestMode)
	}
	for i := range 8 {
		t.Run("parallel_context", func(t *testing.T) {
			t.Parallel()
			_ = i
			rec := httptest.NewRecorder()
			c, engine := gin.CreateTestContext(rec)
			if c == nil || engine == nil {
				t.Fatal("expected non-nil gin test context and engine")
			}
			if gin.IsDebugging() {
				t.Fatal("expected gin debugging to be disabled in test mode")
			}
		})
	}
}

func TestNoPerTestGinSetModeCalls(t *testing.T) {
	t.Parallel()

	entries, err := os.ReadDir(".")
	if err != nil {
		t.Fatalf("read package directory: %v", err)
	}

	fset := token.NewFileSet()
	needle := []byte("SetMode")
	var violations []string
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), "_test.go") {
			continue
		}
		raw, err := os.ReadFile(entry.Name())
		if err != nil {
			t.Fatalf("read %s: %v", entry.Name(), err)
		}
		if !bytes.Contains(raw, needle) {
			continue
		}
		file, err := parser.ParseFile(fset, entry.Name(), raw, 0)
		if err != nil {
			t.Fatalf("parse %s: %v", entry.Name(), err)
		}
		for _, decl := range file.Decls {
			fn, ok := decl.(*ast.FuncDecl)
			if !ok || fn.Body == nil {
				continue
			}
			if fn.Recv == nil && (fn.Name.Name == "TestMain" || fn.Name.Name == "init") {
				continue
			}
			ast.Inspect(fn.Body, func(n ast.Node) bool {
				call, ok := n.(*ast.CallExpr)
				if !ok {
					return true
				}
				sel, ok := call.Fun.(*ast.SelectorExpr)
				if !ok {
					return true
				}
				ident, ok := sel.X.(*ast.Ident)
				if ok && ident.Name == "gin" && sel.Sel.Name == "SetMode" {
					pos := fset.Position(call.Pos())
					violations = append(violations, filepath.Base(pos.Filename)+":"+pos.String()[strings.LastIndex(pos.String(), ":")+1:])
				}
				return true
			})
		}
	}
	if len(violations) > 0 {
		t.Fatalf("found gin.SetMode calls outside TestMain/init (races with parallel tests): %s", strings.Join(violations, ", "))
	}
}

package redact

import (
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path"
	"strconv"
	"strings"
	"testing"
	"testing/fstest"
)

// slogKVStartIndex maps slog logging method names to the index of the first
// attribute/key-value argument (after optional context, level, and message).
var slogKVStartIndex = map[string]int{
	"Debug":        1,
	"Info":         1,
	"Warn":         1,
	"Error":        1,
	"DebugContext": 2,
	"InfoContext":  2,
	"WarnContext":  2,
	"ErrorContext": 2,
	"Log":          3,
	"With":         0,
}

// slogAttrConstructors are the slog constructors whose first argument is an
// attribute key. Group additionally carries nested key-value args from index 1.
var slogAttrConstructors = map[string]bool{
	"Any":      true,
	"Bool":     true,
	"Duration": true,
	"Float64":  true,
	"Group":    true,
	"Int":      true,
	"Int64":    true,
	"String":   true,
	"Time":     true,
	"Uint64":   true,
}

type slogKeyScanSummary struct {
	filesScanned    int
	logCallsScanned int
}

func checkSlogSecretKeys(root fs.FS) (slogKeyScanSummary, []string, error) {
	var summary slogKeyScanSummary
	var violations []string

	err := fs.WalkDir(root, ".", func(name string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if entry.IsDir() {
			return nil
		}
		if path.Ext(name) != ".go" || strings.HasSuffix(name, "_test.go") {
			return nil
		}
		data, err := fs.ReadFile(root, name)
		if err != nil {
			return err
		}
		fset := token.NewFileSet()
		file, err := parser.ParseFile(fset, name, data, 0)
		if err != nil {
			return fmt.Errorf("parse %s: %w", name, err)
		}
		summary.filesScanned++

		slogAliases := slogImportAliases(file)

		recordIfSecret := func(expr ast.Expr, contextLabel string) {
			key, ok := stringLiteralValue(expr)
			if !ok {
				return
			}
			if credentialName(key) {
				line := fset.Position(expr.Pos()).Line
				violations = append(violations, fmt.Sprintf(
					"%s:%d: %s uses secret slog attribute key %q",
					name, line, contextLabel, key,
				))
			}
		}

		checkKVArgs := func(args []ast.Expr, ellipsis bool, start int, contextLabel string) {
			for i := start; i < len(args); {
				if i == len(args)-1 && ellipsis {
					break
				}
				if isSlogAttrNode(args[i], slogAliases) {
					i++
					continue
				}
				recordIfSecret(args[i], contextLabel)
				i += 2
			}
		}

		ast.Inspect(file, func(n ast.Node) bool {
			switch node := n.(type) {
			case *ast.CallExpr:
				sel, ok := node.Fun.(*ast.SelectorExpr)
				if !ok {
					return true
				}
				method := sel.Sel.Name
				if pkg, ok := sel.X.(*ast.Ident); ok && slogAliases[pkg.Name] {
					if start, ok := slogKVStartIndex[method]; ok {
						summary.logCallsScanned++
						checkKVArgs(node.Args, node.Ellipsis.IsValid(), start, pkg.Name+"."+method)
						return true
					}
					if slogAttrConstructors[method] && len(node.Args) > 0 {
						summary.logCallsScanned++
						recordIfSecret(node.Args[0], pkg.Name+"."+method)
						if method == "Group" {
							checkKVArgs(node.Args, node.Ellipsis.IsValid(), 1, pkg.Name+".Group")
						}
						return true
					}
					return true
				}
				if start, ok := slogKVStartIndex[method]; ok && isLoggerReceiver(sel.X, slogAliases) {
					summary.logCallsScanned++
					checkKVArgs(node.Args, node.Ellipsis.IsValid(), start, "logger."+method)
				}
			case *ast.CompositeLit:
				sel, ok := node.Type.(*ast.SelectorExpr)
				if !ok || sel.Sel.Name != "Attr" {
					return true
				}
				pkg, ok := sel.X.(*ast.Ident)
				if !ok || !slogAliases[pkg.Name] {
					return true
				}
				for i, elt := range node.Elts {
					switch e := elt.(type) {
					case *ast.KeyValueExpr:
						if ident, ok := e.Key.(*ast.Ident); ok && ident.Name == "Key" {
							recordIfSecret(e.Value, pkg.Name+".Attr")
						}
					default:
						if i == 0 {
							recordIfSecret(e, pkg.Name+".Attr")
						}
					}
				}
			}
			return true
		})
		return nil
	})
	return summary, violations, err
}

func slogImportAliases(file *ast.File) map[string]bool {
	aliases := map[string]bool{}
	for _, imp := range file.Imports {
		importPath, err := strconv.Unquote(imp.Path.Value)
		if err != nil || importPath != "log/slog" {
			continue
		}
		if imp.Name != nil {
			if imp.Name.Name != "_" && imp.Name.Name != "." {
				aliases[imp.Name.Name] = true
			}
			continue
		}
		aliases["slog"] = true
	}
	return aliases
}

func stringLiteralValue(expr ast.Expr) (string, bool) {
	lit, ok := expr.(*ast.BasicLit)
	if !ok || lit.Kind != token.STRING {
		return "", false
	}
	val, err := strconv.Unquote(lit.Value)
	if err != nil {
		return "", false
	}
	return val, true
}

func isSlogAttrNode(expr ast.Expr, slogAliases map[string]bool) bool {
	switch e := expr.(type) {
	case *ast.CallExpr:
		sel, ok := e.Fun.(*ast.SelectorExpr)
		if !ok {
			return false
		}
		pkg, ok := sel.X.(*ast.Ident)
		return ok && slogAliases[pkg.Name] && slogAttrConstructors[sel.Sel.Name]
	case *ast.CompositeLit:
		sel, ok := e.Type.(*ast.SelectorExpr)
		if !ok || sel.Sel.Name != "Attr" {
			return false
		}
		pkg, ok := sel.X.(*ast.Ident)
		return ok && slogAliases[pkg.Name]
	}
	return false
}

// isLoggerReceiver matches *slog.Logger identifiers, struct fields, and chained
// calls (such as logger, d.logger, r.profile.Logger, slog.Default(), or
// logger.With(...)) even in files that do not directly import log/slog.
func isLoggerReceiver(expr ast.Expr, slogAliases map[string]bool) bool {
	switch e := expr.(type) {
	case *ast.Ident:
		return isLoggerName(e.Name)
	case *ast.SelectorExpr:
		return isLoggerName(e.Sel.Name)
	case *ast.CallExpr:
		sel, ok := e.Fun.(*ast.SelectorExpr)
		if !ok {
			return false
		}
		if pkg, ok := sel.X.(*ast.Ident); ok && slogAliases[pkg.Name] {
			return sel.Sel.Name == "Default" || sel.Sel.Name == "New" || sel.Sel.Name == "With"
		}
		if sel.Sel.Name == "With" || sel.Sel.Name == "WithGroup" {
			return isLoggerReceiver(sel.X, slogAliases)
		}
		return isLoggerName(sel.Sel.Name)
	}
	return false
}

func isLoggerName(name string) bool {
	lower := strings.ToLower(name)
	return lower == "logger" || lower == "log" || strings.HasSuffix(lower, "logger")
}

func TestNoSecretSlogKeysRealTree(t *testing.T) {
	summary, violations, err := checkSlogSecretKeys(os.DirFS("../.."))
	if err != nil {
		t.Fatal(err)
	}
	if summary.filesScanned == 0 || summary.logCallsScanned == 0 {
		t.Fatalf("slog key scan found insufficient coverage: %+v", summary)
	}
	if len(violations) > 0 {
		t.Fatalf("secret slog attribute key violations:\n%s", strings.Join(violations, "\n"))
	}
}

func TestNoSecretSlogKeysRules(t *testing.T) {
	cases := []struct {
		name  string
		files fstest.MapFS
		want  string
	}{
		{
			name: "ordinary keys and credential event names pass",
			files: fstest.MapFS{
				"ok.go": {Data: []byte(`package sample

import (
	"context"
	"log/slog"
)

func emit(ctx context.Context, logger *slog.Logger) {
	slog.Warn("model_source.byok_credentials_invalid", "error", "bad")
	slog.Info("pi.turn.kv_cache", "input_tokens", 10, "output_tokens", 20, "token_count", 30)
	slog.InfoContext(ctx, "runner.cli_credential.stored", slog.String("agent_id", "a1"), "status", "ok")
	logger.With("model", "m1").Debug("done", "phase", "ready")
}
`)},
			},
		},
		{
			name: "test files are skipped",
			files: fstest.MapFS{
				"sample_test.go": {Data: []byte(`package sample

import "log/slog"

func emit() {
	slog.Info("test", "api_key", "v", "password", "v")
}
`)},
			},
		},
		{
			name: "slog.Info with api_key fails",
			files: fstest.MapFS{
				"leak.go": {Data: []byte(`package sample

import "log/slog"

func emit(k string) {
	slog.Info("request.sent", "api_key", k)
}
`)},
			},
			want: `leak.go:6: slog.Info uses secret slog attribute key "api_key"`,
		},
		{
			name: "slog.Warn with password fails",
			files: fstest.MapFS{
				"leak.go": {Data: []byte(`package sample

import "log/slog"

func emit(p string) {
	slog.Warn("auth.failed", "user", "u1", "password", p)
}
`)},
			},
			want: `leak.go:6: slog.Warn uses secret slog attribute key "password"`,
		},
		{
			name: "slog.ErrorContext with authorization fails",
			files: fstest.MapFS{
				"leak.go": {Data: []byte(`package sample

import (
	"context"
	"log/slog"
)

func emit(ctx context.Context, h string) {
	slog.ErrorContext(ctx, "http.failed", "authorization", h)
}
`)},
			},
			want: `leak.go:9: slog.ErrorContext uses secret slog attribute key "authorization"`,
		},
		{
			name: "slog.String with private_key fails",
			files: fstest.MapFS{
				"leak.go": {Data: []byte(`package sample

import "log/slog"

func emit(pem string) {
	slog.Debug("tls.loaded", slog.String("private_key", pem))
}
`)},
			},
			want: `leak.go:6: slog.String uses secret slog attribute key "private_key"`,
		},
		{
			name: "mixed slog.Attr followed by access_token key-value pair fails",
			files: fstest.MapFS{
				"leak.go": {Data: []byte(`package sample

import "log/slog"

func emit(tok string) {
	slog.Info("oauth.done", slog.Int("attempt", 1), "access_token", tok)
}
`)},
			},
			want: `leak.go:6: slog.Info uses secret slog attribute key "access_token"`,
		},
		{
			name: "logger.With without direct slog import catches refresh_token",
			files: fstest.MapFS{
				"leak.go": {Data: []byte(`package sample

func emit(s *service, tok string) {
	s.logger.With("refresh_token", tok).Info("refreshed")
}
`)},
			},
			want: `leak.go:4: logger.With uses secret slog attribute key "refresh_token"`,
		},
		{
			name: "slog.Group catches nested client_secret",
			files: fstest.MapFS{
				"leak.go": {Data: []byte(`package sample

import "log/slog"

func emit(secret string) {
	slog.Info("oauth", slog.Group("oauth", "client_secret", secret))
}
`)},
			},
			want: `leak.go:6: slog.Group uses secret slog attribute key "client_secret"`,
		},
		{
			name: "slog.Attr struct literal catches private_key",
			files: fstest.MapFS{
				"leak.go": {Data: []byte(`package sample

import "log/slog"

func emit(pem string) {
	_ = slog.Attr{Key: "private_key", Value: slog.StringValue(pem)}
}
`)},
			},
			want: `leak.go:6: slog.Attr uses secret slog attribute key "private_key"`,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, violations, err := checkSlogSecretKeys(tc.files)
			if err != nil {
				t.Fatal(err)
			}
			if tc.want == "" {
				if len(violations) > 0 {
					t.Fatalf("expected no violations, got:\n%s", strings.Join(violations, "\n"))
				}
				return
			}
			for _, v := range violations {
				if strings.Contains(v, tc.want) {
					return
				}
			}
			t.Fatalf("no violation contains %q; got:\n%s", tc.want, strings.Join(violations, "\n"))
		})
	}
}

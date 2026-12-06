package layout_test

import (
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"testing"
	"testing/fstest"
	"unicode"
)

// appHandBuiltErrorAllowlist freezes the legacy handler files that still render
// a custom contract error envelope via gin.H instead of writeError.
// contract_server_agent_cli_files.go renders agent-cli-files.yaml's FileError
// object details shape. No new files or additional calls may be added.
var appHandBuiltErrorAllowlist = map[string]int{
	"contract_server_agent_cli_files.go": 1,
}

// appTickerAllowlist freezes the existing real-time loops in internal/app that
// hold a time.Ticker (SSE heartbeats, voice event coalescing, browser pairing
// watch, and the startup write-fence waiter). New background work belongs on
// River instead of a polling loop in internal/app.
var appTickerAllowlist = map[string]int{
	"contract_server_voice_live_events.go": 1,
	"handlers_agent_wakes.go":              1,
	"handlers_herdr_core.go":               2,
	"handlers_human_events.go":             1,
	"handlers_local_browser_connection.go": 1,
	"handlers_pocket_handoff.go":           1,
	"handlers_system_telemetry.go":         1,
	"handlers_voice_events.go":             2,
	"write_fence.go":                       1,
}

// nonConfigEnvAllowlist freezes any non-config internal files permitted to call
// os.Getenv or os.LookupEnv. Keep this empty so all runtime environment reads
// remain centralized in internal/config.
var nonConfigEnvAllowlist = map[string]int{}

var (
	riverJobInsertPattern   = regexp.MustCompile(`(?i)\binsert\s+into\s+(?:public\.)?river_job\b`)
	notifyRiverQueuePattern = regexp.MustCompile(`(?i)\bnotify_river_queue\b`)
)

var secretLogTerms = []string{
	"secret",
	"token",
	"api_key",
	"password",
	"authorization",
	"private_key",
	"credential",
	"cookie",
}

// slogKeyValueArgStart maps slog and *slog.Logger methods that accept
// alternating key/value pairs (or slog.Attr values) to the index where
// attributes start.
var slogKeyValueArgStart = map[string]int{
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

func TestAppErrorEnvelopeRealTree(t *testing.T) {
	violations, err := checkAppErrorEnvelope(os.DirFS("../../../internal/app"))
	if err != nil {
		t.Fatal(err)
	}
	if len(violations) > 0 {
		t.Fatalf("internal/app HTTP error envelope violations:\n%s", strings.Join(violations, "\n"))
	}
}

func TestAppErrorEnvelopeRule(t *testing.T) {
	source := func(body string) *fstest.MapFile {
		return &fstest.MapFile{Data: []byte("package app\n\n" + body)}
	}
	cases := map[string]string{
		"gin.H JSON":             `func f(c *gin.Context) { c.JSON(400, gin.H{"error": "bad"}) }`,
		"gin.H Abort":            `func f(c *gin.Context) { c.AbortWithStatusJSON(401, gin.H{"error": "unauth"}) }`,
		"map[string]any JSON":    `func f(c *gin.Context) { c.JSON(500, map[string]any{"error": "boom"}) }`,
		"map[string]iface Abort": `func f(c *gin.Context) { c.AbortWithStatusJSON(500, map[string]interface{}{"error": "boom"}) }`,
		"map[string]string JSON": `func f(c *gin.Context) { c.JSON(400, map[string]string{"error": "bad"}) }`,
		"aliased gin import":     "import g \"github.com/gin-gonic/gin\"\nfunc f(c *g.Context) { c.JSON(400, g.H{\"error\": \"bad\"}) }",
	}
	for name, body := range cases {
		violations, err := checkAppErrorEnvelope(fstest.MapFS{"handlers_x.go": source(body)})
		if err != nil {
			t.Fatal(err)
		}
		if len(violations) != 1 {
			t.Fatalf("%s: violations=%v, want 1", name, violations)
		}
	}
	overflow := fstest.MapFS{
		"contract_server_agent_cli_files.go": source(`
func f(c *gin.Context) {
	c.JSON(400, gin.H{"error": "first"})
	c.JSON(400, gin.H{"error": "second"})
}
`),
	}
	if violations, err := checkAppErrorEnvelope(overflow); err != nil || len(violations) != 1 {
		t.Fatalf("allowlist overflow: violations=%v err=%v, want 1", violations, err)
	}
	allowed := fstest.MapFS{
		"handlers_x.go":                      source(`func f(a *App, c *gin.Context) { a.writeError(c, 400, "BAD", "bad"); c.JSON(200, gin.H{"status": "ok"}) }`),
		"contract_server_agent_cli_files.go": source(`func f(c *gin.Context) { c.JSON(400, gin.H{"error": gin.H{"code": "x"}}) }`),
		"handlers_x_test.go":                 source(`func f(c *gin.Context) { c.JSON(400, gin.H{"error": "bad"}) }`),
	}
	if violations, err := checkAppErrorEnvelope(allowed); err != nil || len(violations) > 0 {
		t.Fatalf("allowed sources reported: violations=%v err=%v", violations, err)
	}
}

func TestAppNewHasNoGoroutinesRealTree(t *testing.T) {
	violations, err := checkAppNewNoGoroutines(os.DirFS("../../../internal/app"))
	if err != nil {
		t.Fatal(err)
	}
	if len(violations) > 0 {
		t.Fatalf("app.New goroutine violations:\n%s", strings.Join(violations, "\n"))
	}
}

func TestAppNewHasNoGoroutinesRule(t *testing.T) {
	bad := fstest.MapFS{
		"app.go": {Data: []byte("package app\n\nfunc New() {\n\tgo func() {}()\n}\n")},
	}
	if violations, err := checkAppNewNoGoroutines(bad); err != nil || len(violations) != 1 {
		t.Fatalf("goroutine in New: violations=%v err=%v, want 1", violations, err)
	}
	missing := fstest.MapFS{
		"app.go": {Data: []byte("package app\n\nfunc Other() {}\n")},
	}
	if _, err := checkAppNewNoGoroutines(missing); err == nil {
		t.Fatal("missing New should return an error")
	}
	allowed := fstest.MapFS{
		"app.go": {Data: []byte("package app\n\nfunc New() {}\nfunc (a *App) StartWorkers() { go func() {}() }\n")},
	}
	if violations, err := checkAppNewNoGoroutines(allowed); err != nil || len(violations) > 0 {
		t.Fatalf("allowed app.go reported: violations=%v err=%v", violations, err)
	}
}

func TestAppTickersAreAllowlistedRealTree(t *testing.T) {
	violations, err := checkAppTickers(os.DirFS("../../../internal/app"))
	if err != nil {
		t.Fatal(err)
	}
	if len(violations) > 0 {
		t.Fatalf("internal/app ticker violations:\n%s", strings.Join(violations, "\n"))
	}
}

func TestAppTickersRule(t *testing.T) {
	source := func(body string) *fstest.MapFile {
		return &fstest.MapFile{Data: []byte("package app\n\n" + body)}
	}
	cases := map[string]string{
		"NewTicker":      `func f() { _ = time.NewTicker(1) }`,
		"Tick":           `func f() { _ = time.Tick(1) }`,
		"aliased import": "import clk \"time\"\nfunc f() { _ = clk.NewTicker(1) }",
	}
	for name, body := range cases {
		violations, err := checkAppTickers(fstest.MapFS{"handlers_poll.go": source(body)})
		if err != nil {
			t.Fatal(err)
		}
		if len(violations) != 1 {
			t.Fatalf("%s: violations=%v, want 1", name, violations)
		}
	}
	overflow := fstest.MapFS{
		"write_fence.go": source("func f() { _ = time.NewTicker(1); _ = time.NewTicker(2) }\n"),
	}
	if violations, err := checkAppTickers(overflow); err != nil || len(violations) != 1 {
		t.Fatalf("allowlist overflow: violations=%v err=%v, want 1", violations, err)
	}
	allowed := fstest.MapFS{
		"write_fence.go":           source("func f() { _ = time.NewTicker(1) }\n"),
		"handlers_voice_events.go": source("func f() { _ = time.NewTicker(1); _ = time.NewTicker(2) }\n"),
		"handlers_other.go":        source("func f() { _ = time.NewTimer(1) }\n"),
		"handlers_other_test.go":   source("func f() { _ = time.NewTicker(1) }\n"),
	}
	if violations, err := checkAppTickers(allowed); err != nil || len(violations) > 0 {
		t.Fatalf("allowed tickers reported: violations=%v err=%v", violations, err)
	}
}

func TestRiverJobInsertNotifiesQueueRealTree(t *testing.T) {
	violations, err := checkRiverJobInsertNotifies(
		os.DirFS("../../../migrations"),
		os.DirFS("../../../internal"),
	)
	if err != nil {
		t.Fatal(err)
	}
	if len(violations) > 0 {
		t.Fatalf("river_job insert notification violations:\n%s", strings.Join(violations, "\n"))
	}
}

func TestRiverJobInsertNotifiesQueueRule(t *testing.T) {
	badMigrations := fstest.MapFS{
		"00999_missing.sql": {Data: []byte("INSERT INTO river_job (kind, queue, args) VALUES ('x', 'default', '{}');\n")},
		"01000_comment_only.sql": {Data: []byte(`
INSERT INTO public.river_job (kind, queue, args) VALUES ('x', 'default', '{}');
-- notify_river_queue('default')
`)},
	}
	violations, err := checkRiverJobInsertNotifies(badMigrations, nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(violations) != 2 {
		t.Fatalf("bad migrations: violations=%v, want 2", violations)
	}

	badGo := fstest.MapFS{
		"jobs/missing.go": {Data: []byte("package jobs\n\nconst q = `INSERT INTO public.river_job(kind, queue) VALUES ('a', 'b')`\n// notify_river_queue\n")},
	}
	violations, err = checkRiverJobInsertNotifies(nil, badGo)
	if err != nil {
		t.Fatal(err)
	}
	if len(violations) != 1 {
		t.Fatalf("bad Go file: violations=%v, want 1", violations)
	}

	allowedMigrations := fstest.MapFS{
		"00999_ok.sql":      {Data: []byte("INSERT INTO public.river_job (kind, queue, args) VALUES ('x', 'default', '{}');\nSELECT notify_river_queue('default');\n")},
		"01000_comment.sql": {Data: []byte("-- INSERT INTO river_job does not count in a comment\nSELECT 1;\n")},
	}
	allowedGo := fstest.MapFS{
		"jobs/ok.go":        {Data: []byte("package jobs\n\nconst q = `INSERT INTO river_job(kind, queue) VALUES ('a', 'b')`\nconst n = `SELECT notify_river_queue('b')`\n")},
		"jobs/comment.go":   {Data: []byte("package jobs\n\n// INSERT INTO river_job in a comment is ignored.\nvar x = 1\n")},
		"jobs/skip_test.go": {Data: []byte("package jobs\n\nconst q = `INSERT INTO river_job(kind, queue) VALUES ('a', 'b')`\n")},
	}
	if violations, err := checkRiverJobInsertNotifies(allowedMigrations, allowedGo); err != nil || len(violations) > 0 {
		t.Fatalf("allowed river_job sources reported: violations=%v err=%v", violations, err)
	}
}

func TestNoSecretSlogKeysRealTree(t *testing.T) {
	violations, err := checkNoSecretSlogKeys(os.DirFS("../../../internal"))
	if err != nil {
		t.Fatal(err)
	}
	if len(violations) > 0 {
		t.Fatalf("secret slog attribute key violations:\n%s", strings.Join(violations, "\n"))
	}
}

func TestNoSecretSlogKeysRule(t *testing.T) {
	source := func(body string) *fstest.MapFile {
		return &fstest.MapFile{Data: []byte("package demo\n\nimport \"log/slog\"\n\n" + body)}
	}
	badCases := map[string]string{
		"slog.Info secret":        `func f(v string) { slog.Info("evt", "secret", v) }`,
		"logger.Warn token":       `func f(a *App, v string) { a.logger.Warn("evt", "access_token", v) }`,
		"ErrorContext api_key":    `func f(ctx C, l *slog.Logger, v string) { l.ErrorContext(ctx, "evt", "soniox_api_key", v) }`,
		"slog.Log password":       `func f(ctx C, v string) { slog.Log(ctx, slog.LevelInfo, "evt", "password", v) }`,
		"LogAttrs authorization":  `func f(ctx C, v string) { slog.LogAttrs(ctx, slog.LevelInfo, "evt", slog.String("authorization", v)) }`,
		"logger.With private_key": `func f(l *slog.Logger, v string) { _ = l.With("private_key", v) }`,
		"credential suffix":       `func f(v string) { slog.Debug("evt", "agent_credential", v) }`,
		"cookie suffix":           `func f(v string) { slog.Info("evt", "session_cookie", v) }`,
		"camelCase token":         `func f(v string) { slog.Info("evt", "accessToken", v) }`,
		"standalone slog.Any":     `func f(v string) { _ = slog.Any("client_secret", v) }`,
		"slog.Attr literal":       `func f(v any) { _ = slog.Attr{Key: "token", Value: slog.AnyValue(v)} }`,
		"mixed attr then kv":      `func f(v string) { slog.Info("evt", slog.Int("ok", 1), "refresh_token", v) }`,
		"group nested":            `func f(v string) { slog.Info("evt", slog.Group("auth", "api_key", v)) }`,
	}
	for name, body := range badCases {
		violations, err := checkNoSecretSlogKeys(fstest.MapFS{"svc/bad.go": source(body)})
		if err != nil {
			t.Fatal(err)
		}
		if len(violations) != 1 {
			t.Fatalf("%s: violations=%v, want 1", name, violations)
		}
	}

	allowed := fstest.MapFS{
		"svc/good.go": source(`
func f(a *App, id string, n int) {
	slog.Info("account password change",
		"token_count", n,
		"max_tokens", n,
		"tokenCount", n,
		"maxTokens", n,
		"token_id", id,
		"credential_id", id,
		"app_key", id,
		"context_key", id,
		"object_key", id,
		"reason", "secret_seed_missing",
	)
	a.logger.Warn("voice.media_unavailable", "reason", "secret_seed_missing")
}
`),
		"svc/skip_test.go": source(`func f(v string) { slog.Info("evt", "token", v) }`),
	}
	if violations, err := checkNoSecretSlogKeys(allowed); err != nil || len(violations) > 0 {
		t.Fatalf("allowed log keys reported: violations=%v err=%v", violations, err)
	}
}

func TestConfigOnlyEnvReadsRealTree(t *testing.T) {
	violations, err := checkConfigOnlyEnv(os.DirFS("../../../internal"))
	if err != nil {
		t.Fatal(err)
	}
	if len(violations) > 0 {
		t.Fatalf("non-config os.Getenv/os.LookupEnv violations:\n%s", strings.Join(violations, "\n"))
	}
}

func TestConfigOnlyEnvReadsRule(t *testing.T) {
	badCases := map[string]string{
		"os.Getenv":      "package svc\n\nimport \"os\"\nfunc f() string { return os.Getenv(\"FOO\") }\n",
		"os.LookupEnv":   "package svc\n\nimport \"os\"\nfunc f() (string, bool) { return os.LookupEnv(\"FOO\") }\n",
		"aliased import": "package svc\n\nimport sys \"os\"\nfunc f() string { return sys.Getenv(\"FOO\") }\n",
	}
	for name, body := range badCases {
		violations, err := checkConfigOnlyEnv(fstest.MapFS{"svc/env.go": {Data: []byte(body)}})
		if err != nil {
			t.Fatal(err)
		}
		if len(violations) != 1 {
			t.Fatalf("%s: violations=%v, want 1", name, violations)
		}
	}
	allowed := fstest.MapFS{
		"config/config.go": {Data: []byte("package config\n\nimport \"os\"\nfunc f() string { return os.Getenv(\"FOO\") }\n")},
		"svc/env_test.go":  {Data: []byte("package svc\n\nimport \"os\"\nfunc f() string { return os.Getenv(\"FOO\") }\n")},
	}
	if violations, err := checkConfigOnlyEnv(allowed); err != nil || len(violations) > 0 {
		t.Fatalf("allowed env reads reported: violations=%v err=%v", violations, err)
	}
}

func checkAppErrorEnvelope(root fs.FS) ([]string, error) {
	var violations []string
	fset := token.NewFileSet()
	err := fs.WalkDir(root, ".", func(name string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if entry.IsDir() {
			if name != "." {
				return fs.SkipDir
			}
			return nil
		}
		base := path.Base(name)
		if !strings.HasSuffix(base, ".go") || strings.HasSuffix(base, "_test.go") {
			return nil
		}
		data, err := fs.ReadFile(root, name)
		if err != nil {
			return err
		}
		file, err := parser.ParseFile(fset, name, data, 0)
		if err != nil {
			return err
		}
		ginNames := importedPackageNames(file, "github.com/gin-gonic/gin", "gin")
		allowedCount := appHandBuiltErrorAllowlist[base]
		seen := 0
		ast.Inspect(file, func(node ast.Node) bool {
			call, ok := node.(*ast.CallExpr)
			if !ok || len(call.Args) < 2 {
				return true
			}
			sel, ok := call.Fun.(*ast.SelectorExpr)
			if !ok || (sel.Sel.Name != "JSON" && sel.Sel.Name != "AbortWithStatusJSON") {
				return true
			}
			if !isHandBuiltErrorMap(call.Args[1], ginNames) {
				return true
			}
			seen++
			if seen > allowedCount {
				violations = append(violations, fmt.Sprintf("%s: hand-built error map in %s; use writeError instead", fset.Position(call.Pos()), sel.Sel.Name))
			}
			return true
		})
		return nil
	})
	sort.Strings(violations)
	return violations, err
}

func isHandBuiltErrorMap(expr ast.Expr, ginNames map[string]bool) bool {
	for {
		paren, ok := expr.(*ast.ParenExpr)
		if !ok {
			break
		}
		expr = paren.X
	}
	lit, ok := expr.(*ast.CompositeLit)
	if !ok || !isErrorMapType(lit.Type, ginNames) {
		return false
	}
	for _, elt := range lit.Elts {
		kv, ok := elt.(*ast.KeyValueExpr)
		if !ok {
			continue
		}
		if key, ok := stringLiteralValue(kv.Key); ok && key == "error" {
			return true
		}
	}
	return false
}

func isErrorMapType(expr ast.Expr, ginNames map[string]bool) bool {
	switch typ := expr.(type) {
	case *ast.SelectorExpr:
		ident, ok := typ.X.(*ast.Ident)
		return ok && ginNames[ident.Name] && typ.Sel.Name == "H"
	case *ast.MapType:
		keyIdent, ok := typ.Key.(*ast.Ident)
		if !ok || keyIdent.Name != "string" {
			return false
		}
		switch val := typ.Value.(type) {
		case *ast.Ident:
			return val.Name == "any" || val.Name == "string"
		case *ast.InterfaceType:
			return val.Methods == nil || len(val.Methods.List) == 0
		}
	}
	return false
}

func checkAppNewNoGoroutines(root fs.FS) ([]string, error) {
	data, err := fs.ReadFile(root, "app.go")
	if err != nil {
		return nil, err
	}
	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, "app.go", data, 0)
	if err != nil {
		return nil, err
	}
	var newFn *ast.FuncDecl
	for _, decl := range file.Decls {
		fn, ok := decl.(*ast.FuncDecl)
		if ok && fn.Recv == nil && fn.Name.Name == "New" {
			newFn = fn
			break
		}
	}
	if newFn == nil || newFn.Body == nil {
		return nil, fmt.Errorf("app.go does not declare func New")
	}
	var violations []string
	ast.Inspect(newFn.Body, func(node ast.Node) bool {
		if goStmt, ok := node.(*ast.GoStmt); ok {
			violations = append(violations, fmt.Sprintf("%s: app.New must not start goroutines; move background work to StartWorkers", fset.Position(goStmt.Pos())))
		}
		return true
	})
	sort.Strings(violations)
	return violations, nil
}

func checkAppTickers(root fs.FS) ([]string, error) {
	var violations []string
	fset := token.NewFileSet()
	err := fs.WalkDir(root, ".", func(name string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if entry.IsDir() {
			if name != "." {
				return fs.SkipDir
			}
			return nil
		}
		base := path.Base(name)
		if !strings.HasSuffix(base, ".go") || strings.HasSuffix(base, "_test.go") {
			return nil
		}
		data, err := fs.ReadFile(root, name)
		if err != nil {
			return err
		}
		file, err := parser.ParseFile(fset, name, data, 0)
		if err != nil {
			return err
		}
		timeNames := importedPackageNames(file, "time", "time")
		allowedCount := appTickerAllowlist[base]
		seen := 0
		ast.Inspect(file, func(node ast.Node) bool {
			call, ok := node.(*ast.CallExpr)
			if !ok {
				return true
			}
			sel, ok := call.Fun.(*ast.SelectorExpr)
			if !ok {
				return true
			}
			ident, ok := sel.X.(*ast.Ident)
			if !ok || !timeNames[ident.Name] {
				return true
			}
			if sel.Sel.Name != "NewTicker" && sel.Sel.Name != "Tick" {
				return true
			}
			seen++
			if seen > allowedCount {
				violations = append(violations, fmt.Sprintf("%s: unlisted %s.%s polling loop in internal/app; use River periodic jobs or document a real-time exception", fset.Position(call.Pos()), ident.Name, sel.Sel.Name))
			}
			return true
		})
		return nil
	})
	sort.Strings(violations)
	return violations, err
}

func checkRiverJobInsertNotifies(migrationsRoot, internalRoot fs.FS) ([]string, error) {
	var violations []string
	if migrationsRoot != nil {
		err := fs.WalkDir(migrationsRoot, ".", func(name string, entry fs.DirEntry, err error) error {
			if err != nil || entry.IsDir() || !strings.HasSuffix(name, ".sql") {
				return err
			}
			data, err := fs.ReadFile(migrationsRoot, name)
			if err != nil {
				return err
			}
			sqlBody := stripSQLComments(string(data))
			if riverJobInsertPattern.MatchString(sqlBody) && !notifyRiverQueuePattern.MatchString(sqlBody) {
				violations = append(violations, fmt.Sprintf("migrations/%s: INSERT INTO river_job must call notify_river_queue in the same file", name))
			}
			return nil
		})
		if err != nil {
			return nil, err
		}
	}
	if internalRoot != nil {
		fset := token.NewFileSet()
		err := fs.WalkDir(internalRoot, ".", func(name string, entry fs.DirEntry, err error) error {
			if err != nil || entry.IsDir() {
				return err
			}
			base := path.Base(name)
			if !strings.HasSuffix(base, ".go") || strings.HasSuffix(base, "_test.go") {
				return nil
			}
			data, err := fs.ReadFile(internalRoot, name)
			if err != nil {
				return err
			}
			file, err := parser.ParseFile(fset, name, data, 0)
			if err != nil {
				return err
			}
			var insertPos token.Pos
			hasNotify := false
			ast.Inspect(file, func(node ast.Node) bool {
				text, ok := stringLiteralValue(node)
				if !ok {
					return true
				}
				if insertPos == token.NoPos && riverJobInsertPattern.MatchString(text) {
					insertPos = node.Pos()
				}
				if notifyRiverQueuePattern.MatchString(text) {
					hasNotify = true
				}
				return true
			})
			if insertPos != token.NoPos && !hasNotify {
				violations = append(violations, fmt.Sprintf("internal/%s: INSERT INTO river_job must call notify_river_queue in the same file", fset.Position(insertPos)))
			}
			return nil
		})
		if err != nil {
			return nil, err
		}
	}
	sort.Strings(violations)
	return violations, nil
}

// stripSQLComments removes -- and /* */ comments while keeping single-quoted
// SQL string literals intact so commented-out calls never satisfy the check.
func stripSQLComments(src string) string {
	var out strings.Builder
	out.Grow(len(src))
	inSingle := false
	for i := 0; i < len(src); {
		if inSingle {
			if src[i] == '\'' {
				out.WriteByte(src[i])
				i++
				if i < len(src) && src[i] == '\'' {
					out.WriteByte(src[i])
					i++
					continue
				}
				inSingle = false
				continue
			}
			out.WriteByte(src[i])
			i++
			continue
		}
		if src[i] == '\'' {
			inSingle = true
			out.WriteByte(src[i])
			i++
			continue
		}
		if src[i] == '-' && i+1 < len(src) && src[i+1] == '-' {
			i += 2
			for i < len(src) && src[i] != '\n' {
				i++
			}
			continue
		}
		if src[i] == '/' && i+1 < len(src) && src[i+1] == '*' {
			i += 2
			for i+1 < len(src) && !(src[i] == '*' && src[i+1] == '/') {
				i++
			}
			if i+1 < len(src) {
				i += 2
			}
			out.WriteByte(' ')
			continue
		}
		out.WriteByte(src[i])
		i++
	}
	return out.String()
}

func checkNoSecretSlogKeys(internalRoot fs.FS) ([]string, error) {
	var violations []string
	fset := token.NewFileSet()
	err := fs.WalkDir(internalRoot, ".", func(name string, entry fs.DirEntry, err error) error {
		if err != nil || entry.IsDir() {
			return err
		}
		base := path.Base(name)
		if !strings.HasSuffix(base, ".go") || strings.HasSuffix(base, "_test.go") {
			return nil
		}
		data, err := fs.ReadFile(internalRoot, name)
		if err != nil {
			return err
		}
		file, err := parser.ParseFile(fset, name, data, 0)
		if err != nil {
			return err
		}
		slogNames := importedPackageNames(file, "log/slog", "slog")
		reported := map[token.Pos]bool{}
		reportKey := func(pos token.Pos, key string) {
			if reported[pos] || !isSecretLogKey(key) {
				return
			}
			reported[pos] = true
			violations = append(violations, fmt.Sprintf("%s: secret slog attribute key %q is forbidden", fset.Position(pos), key))
		}
		var inspectAttrArg func(expr ast.Expr)
		inspectAttrArg = func(expr ast.Expr) {
			switch node := expr.(type) {
			case *ast.CallExpr:
				sel, ok := node.Fun.(*ast.SelectorExpr)
				if !ok {
					return
				}
				ident, ok := sel.X.(*ast.Ident)
				if !ok || !slogNames[ident.Name] || !slogAttrConstructors[sel.Sel.Name] || len(node.Args) == 0 {
					return
				}
				if key, ok := stringLiteralValue(node.Args[0]); ok {
					reportKey(node.Args[0].Pos(), key)
				}
				if sel.Sel.Name == "Group" && len(node.Args) > 1 {
					inspectKVArgs(node.Args[1:], slogNames, reportKey, inspectAttrArg)
				}
			case *ast.CompositeLit:
				sel, ok := node.Type.(*ast.SelectorExpr)
				if !ok {
					return
				}
				ident, ok := sel.X.(*ast.Ident)
				if !ok || !slogNames[ident.Name] || sel.Sel.Name != "Attr" {
					return
				}
				for _, elt := range node.Elts {
					kv, ok := elt.(*ast.KeyValueExpr)
					if !ok {
						continue
					}
					field, ok := kv.Key.(*ast.Ident)
					if !ok || field.Name != "Key" {
						continue
					}
					if key, ok := stringLiteralValue(kv.Value); ok {
						reportKey(kv.Value.Pos(), key)
					}
				}
			}
		}
		ast.Inspect(file, func(node ast.Node) bool {
			switch n := node.(type) {
			case *ast.CompositeLit:
				inspectAttrArg(n)
			case *ast.CallExpr:
				inspectAttrArg(n)
				sel, ok := n.Fun.(*ast.SelectorExpr)
				if !ok {
					return true
				}
				if !isLoggerReceiver(sel.X, slogNames) {
					return true
				}
				if sel.Sel.Name == "LogAttrs" {
					for i := 3; i < len(n.Args); i++ {
						inspectAttrArg(n.Args[i])
					}
					return true
				}
				start, ok := slogKeyValueArgStart[sel.Sel.Name]
				if !ok || len(n.Args) <= start {
					return true
				}
				inspectKVArgs(n.Args[start:], slogNames, reportKey, inspectAttrArg)
			}
			return true
		})
		return nil
	})
	sort.Strings(violations)
	return violations, err
}

func inspectKVArgs(args []ast.Expr, slogNames map[string]bool, reportKey func(token.Pos, string), inspectAttr func(ast.Expr)) {
	for i := 0; i < len(args); {
		if isSlogAttrExpr(args[i], slogNames) {
			inspectAttr(args[i])
			i++
			continue
		}
		if key, ok := stringLiteralValue(args[i]); ok {
			reportKey(args[i].Pos(), key)
		}
		i += 2
	}
}

func isSlogAttrExpr(expr ast.Expr, slogNames map[string]bool) bool {
	switch node := expr.(type) {
	case *ast.CallExpr:
		sel, ok := node.Fun.(*ast.SelectorExpr)
		if !ok {
			return false
		}
		ident, ok := sel.X.(*ast.Ident)
		return ok && slogNames[ident.Name] && slogAttrConstructors[sel.Sel.Name]
	case *ast.CompositeLit:
		sel, ok := node.Type.(*ast.SelectorExpr)
		if !ok {
			return false
		}
		ident, ok := sel.X.(*ast.Ident)
		return ok && slogNames[ident.Name] && sel.Sel.Name == "Attr"
	}
	return false
}

func isLoggerReceiver(expr ast.Expr, slogNames map[string]bool) bool {
	switch node := expr.(type) {
	case *ast.Ident:
		return slogNames[node.Name] || looksLikeLoggerName(node.Name)
	case *ast.SelectorExpr:
		return looksLikeLoggerName(node.Sel.Name)
	case *ast.CallExpr:
		sel, ok := node.Fun.(*ast.SelectorExpr)
		if !ok {
			return false
		}
		if ident, ok := sel.X.(*ast.Ident); ok && slogNames[ident.Name] && (sel.Sel.Name == "Default" || sel.Sel.Name == "With") {
			return true
		}
		return (sel.Sel.Name == "With" || sel.Sel.Name == "WithGroup") && isLoggerReceiver(sel.X, slogNames)
	}
	return false
}

func looksLikeLoggerName(name string) bool {
	lower := strings.ToLower(name)
	return lower == "l" || strings.Contains(lower, "log")
}

func isSecretLogKey(key string) bool {
	norm := normalizeLogKey(key)
	for _, term := range secretLogTerms {
		if norm == term ||
			strings.HasSuffix(norm, "_"+term) ||
			strings.HasSuffix(norm, "-"+term) ||
			strings.HasSuffix(norm, "."+term) {
			return true
		}
	}
	return false
}

func normalizeLogKey(key string) string {
	trimmed := strings.TrimSpace(key)
	runes := []rune(trimmed)
	var out strings.Builder
	out.Grow(len(trimmed) + 4)
	for i, r := range runes {
		if unicode.IsUpper(r) {
			if i > 0 {
				prev := runes[i-1]
				nextLower := i+1 < len(runes) && unicode.IsLower(runes[i+1])
				if unicode.IsLower(prev) || unicode.IsDigit(prev) || (unicode.IsUpper(prev) && nextLower) {
					out.WriteByte('_')
				}
			}
			out.WriteRune(unicode.ToLower(r))
			continue
		}
		out.WriteRune(r)
	}
	return out.String()
}

func checkConfigOnlyEnv(internalRoot fs.FS) ([]string, error) {
	var violations []string
	fset := token.NewFileSet()
	err := fs.WalkDir(internalRoot, ".", func(name string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if entry.IsDir() {
			if name == "config" {
				return fs.SkipDir
			}
			return nil
		}
		base := path.Base(name)
		if !strings.HasSuffix(base, ".go") || strings.HasSuffix(base, "_test.go") {
			return nil
		}
		data, err := fs.ReadFile(internalRoot, name)
		if err != nil {
			return err
		}
		file, err := parser.ParseFile(fset, name, data, 0)
		if err != nil {
			return err
		}
		osNames := importedPackageNames(file, "os", "os")
		allowedCount := nonConfigEnvAllowlist[name]
		seen := 0
		ast.Inspect(file, func(node ast.Node) bool {
			call, ok := node.(*ast.CallExpr)
			if !ok {
				return true
			}
			sel, ok := call.Fun.(*ast.SelectorExpr)
			if !ok {
				return true
			}
			ident, ok := sel.X.(*ast.Ident)
			if !ok || !osNames[ident.Name] {
				return true
			}
			if sel.Sel.Name != "Getenv" && sel.Sel.Name != "LookupEnv" {
				return true
			}
			seen++
			if seen > allowedCount {
				violations = append(violations, fmt.Sprintf("%s: %s.%s outside internal/config; pass typed settings from internal/config", fset.Position(call.Pos()), ident.Name, sel.Sel.Name))
			}
			return true
		})
		return nil
	})
	sort.Strings(violations)
	return violations, err
}

// importedPackageNames returns the local identifiers bound to importPath in
// file. When importPath is not explicitly imported and defaultName is not bound
// to another package, defaultName is included so minimal test snippets without
// import blocks are still checked.
func importedPackageNames(file *ast.File, importPath, defaultName string) map[string]bool {
	names := map[string]bool{}
	foundTarget := false
	defaultShadowed := false
	for _, spec := range file.Imports {
		pkgPath, err := strconv.Unquote(spec.Path.Value)
		if err != nil {
			continue
		}
		local := path.Base(pkgPath)
		if spec.Name != nil {
			if spec.Name.Name == "_" || spec.Name.Name == "." {
				continue
			}
			local = spec.Name.Name
		}
		if pkgPath == importPath {
			foundTarget = true
			names[local] = true
		} else if local == defaultName {
			defaultShadowed = true
		}
	}
	if !foundTarget && !defaultShadowed {
		names[defaultName] = true
	}
	return names
}

func stringLiteralValue(node ast.Node) (string, bool) {
	lit, ok := node.(*ast.BasicLit)
	if !ok || lit.Kind != token.STRING {
		return "", false
	}
	value, err := strconv.Unquote(lit.Value)
	if err != nil {
		return "", false
	}
	return value, true
}

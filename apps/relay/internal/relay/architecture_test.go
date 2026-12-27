package relay

import (
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path"
	"sort"
	"strconv"
	"strings"
	"testing"
	"testing/fstest"
)

var relayForbiddenFSWrites = map[string]bool{
	"Create":    true,
	"OpenFile":  true,
	"WriteFile": true,
	"Mkdir":     true,
	"MkdirAll":  true,
}

type relayLogPolicy struct {
	eventPrefix string
	allowedKeys map[string]bool
}

// relayLogPolicies pins the exact event prefix and safe metadata attribute keys
// permitted in each Relay runtime package. Payloads, tickets, proofs, keys,
// push grants, Expo tokens, and client addresses must never be logged.
var relayLogPolicies = map[string]relayLogPolicy{
	"internal/relay": {
		eventPrefix: "relay.",
		allowedKeys: map[string]bool{
			"bytes_to_host":    true,
			"bytes_to_phone":   true,
			"conn":             true,
			"duration_ms":      true,
			"host_close_code":  true,
			"host_id":          true,
			"phone_close_code": true,
			"reason":           true,
			"replaced":         true,
			"route":            true,
			"spares":           true,
		},
	},
	"internal/push": {
		eventPrefix: "push.",
		allowedKeys: map[string]bool{
			"error":    true,
			"event":    true,
			"kind":     true,
			"provider": true,
			"state":    true,
		},
	},
}

type slogMethodSpec struct {
	msgIndex   int
	attrStart  int
	attrsOnly  bool
	hasMessage bool
}

var relaySlogMethods = map[string]slogMethodSpec{
	"Debug":        {msgIndex: 0, attrStart: 1, hasMessage: true},
	"Info":         {msgIndex: 0, attrStart: 1, hasMessage: true},
	"Warn":         {msgIndex: 0, attrStart: 1, hasMessage: true},
	"Error":        {msgIndex: 0, attrStart: 1, hasMessage: true},
	"DebugContext": {msgIndex: 1, attrStart: 2, hasMessage: true},
	"InfoContext":  {msgIndex: 1, attrStart: 2, hasMessage: true},
	"WarnContext":  {msgIndex: 1, attrStart: 2, hasMessage: true},
	"ErrorContext": {msgIndex: 1, attrStart: 2, hasMessage: true},
	"Log":          {msgIndex: 2, attrStart: 3, hasMessage: true},
	"LogAttrs":     {msgIndex: 2, attrStart: 3, attrsOnly: true, hasMessage: true},
	"With":         {msgIndex: -1, attrStart: 0, hasMessage: false},
}

var relaySlogAttrConstructors = map[string]bool{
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

func TestRelayStatelessAndConfigOnlyEnv(t *testing.T) {
	t.Parallel()
	files, violations, err := checkRelayStatelessAndConfigEnv(os.DirFS("../.."))
	if err != nil {
		t.Fatal(err)
	}
	if files == 0 {
		t.Fatal("architecture scan found no Relay Go source files")
	}
	if len(violations) > 0 {
		t.Fatalf("Relay stateless/config-env violations:\n%s", strings.Join(violations, "\n"))
	}
}

func TestRelayStatelessAndConfigOnlyEnvRules(t *testing.T) {
	t.Parallel()
	cases := map[string]fstest.MapFS{
		"database/sql import": {
			"internal/relay/db.go": {Data: []byte("package relay\n\nimport _ \"database/sql\"\n")},
		},
		"pgx import": {
			"internal/push/db.go": {Data: []byte("package push\n\nimport _ \"github.com/jackc/pgx/v5/pgxpool\"\n")},
		},
		"os.Create": {
			"internal/relay/fs.go": {Data: []byte("package relay\n\nimport \"os\"\nfunc f() { _, _ = os.Create(\"x\") }\n")},
		},
		"os.OpenFile": {
			"internal/relay/fs.go": {Data: []byte("package relay\n\nimport \"os\"\nfunc f() { _, _ = os.OpenFile(\"x\", 0, 0) }\n")},
		},
		"os.WriteFile": {
			"internal/push/fs.go": {Data: []byte("package push\n\nimport \"os\"\nfunc f() { _ = os.WriteFile(\"x\", nil, 0) }\n")},
		},
		"os.Mkdir": {
			"cmd/relay/fs.go": {Data: []byte("package main\n\nimport \"os\"\nfunc f() { _ = os.Mkdir(\"x\", 0) }\n")},
		},
		"os.MkdirAll aliased": {
			"internal/config/fs.go": {Data: []byte("package config\n\nimport sys \"os\"\nfunc f() { _ = sys.MkdirAll(\"x\", 0) }\n")},
		},
		"os.Getenv outside config": {
			"internal/relay/env.go": {Data: []byte("package relay\n\nimport \"os\"\nfunc f() string { return os.Getenv(\"RELAY_X\") }\n")},
		},
		"os.LookupEnv in cmd": {
			"cmd/relay/env.go": {Data: []byte("package main\n\nimport \"os\"\nfunc f() (string, bool) { return os.LookupEnv(\"RELAY_X\") }\n")},
		},
	}
	for name, fixture := range cases {
		_, violations, err := checkRelayStatelessAndConfigEnv(fixture)
		if err != nil {
			t.Fatal(err)
		}
		if len(violations) != 1 {
			t.Fatalf("%s: violations=%v, want 1", name, violations)
		}
	}

	allowed := fstest.MapFS{
		"internal/config/config.go": {Data: []byte("package config\n\nimport \"os\"\nfunc Load() string { v, _ := os.LookupEnv(\"RELAY_X\"); return v + os.Getenv(\"RELAY_Y\") }\n")},
		"cmd/relay/main.go":         {Data: []byte("package main\n\nimport \"os\"\nfunc main() { _ = os.Stdout }\n")},
		"internal/relay/x_test.go":  {Data: []byte("package relay\n\nimport \"os\"\nfunc f() { _, _ = os.Create(\"x\"); _ = os.Getenv(\"X\") }\n")},
	}
	if _, violations, err := checkRelayStatelessAndConfigEnv(allowed); err != nil || len(violations) > 0 {
		t.Fatalf("allowed Relay sources reported: violations=%v err=%v", violations, err)
	}
}

func TestRelaySlogConventions(t *testing.T) {
	t.Parallel()
	callsByPkg, violations, err := checkRelaySlogConventions(os.DirFS("../.."))
	if err != nil {
		t.Fatal(err)
	}
	for pkgDir := range relayLogPolicies {
		if callsByPkg[pkgDir] == 0 {
			t.Fatalf("slog scan found no logger calls in %s", pkgDir)
		}
	}
	if len(violations) > 0 {
		t.Fatalf("Relay slog convention violations:\n%s", strings.Join(violations, "\n"))
	}
}

func TestRelaySlogConventionsRules(t *testing.T) {
	t.Parallel()
	cases := map[string]fstest.MapFS{
		"relay missing prefix": {
			"internal/relay/log.go": {Data: []byte("package relay\n\nfunc f(s *Server) { s.logger.Info(\"host_online\", \"host_id\", \"h\") }\n")},
		},
		"relay wrong prefix": {
			"internal/relay/log.go": {Data: []byte("package relay\n\nfunc f(s *Server) { s.logger.Info(\"push.delivered\") }\n")},
		},
		"relay empty suffix": {
			"internal/relay/log.go": {Data: []byte("package relay\n\nfunc f(s *Server) { s.logger.Info(\"relay.\") }\n")},
		},
		"push wrong prefix": {
			"internal/push/log.go": {Data: []byte("package push\n\nfunc f(s *Service) { s.options.Logger.Info(\"relay.delivered\") }\n")},
		},
		"dynamic event message": {
			"internal/relay/log.go": {Data: []byte("package relay\n\nfunc f(s *Server, msg string) { s.logger.Info(msg) }\n")},
		},
		"relay disallowed payload key": {
			"internal/relay/log.go": {Data: []byte("package relay\n\nfunc f(s *Server, b []byte) { s.logger.Info(\"relay.splice_opened\", \"payload\", b) }\n")},
		},
		"relay disallowed client_ip key": {
			"internal/relay/log.go": {Data: []byte("package relay\n\nfunc f(s *Server, ip string) { s.logger.Warn(\"relay.rate_limited\", \"client_ip\", ip) }\n")},
		},
		"relay disallowed ticket key": {
			"internal/relay/log.go": {Data: []byte("package relay\n\nfunc f(s *Server, tk string) { s.logger.Info(\"relay.host_online\", \"ticket\", tk) }\n")},
		},
		"push disallowed expo token key": {
			"internal/push/log.go": {Data: []byte("package push\n\nfunc f(s *Service, tok string) { s.options.Logger.Info(\"push.delivered\", \"token\", tok) }\n")},
		},
		"push disallowed grant key": {
			"internal/push/log.go": {Data: []byte("package push\n\nfunc f(s *Service, g string) { s.options.Logger.Warn(\"push.delivery_failed\", \"grant\", g) }\n")},
		},
		"dynamic attribute key": {
			"internal/relay/log.go": {Data: []byte("package relay\n\nfunc f(s *Server, k string) { s.logger.Info(\"relay.host_online\", k, \"v\") }\n")},
		},
		"dangling odd attribute": {
			"internal/relay/log.go": {Data: []byte("package relay\n\nfunc f(s *Server) { s.logger.Info(\"relay.host_online\", \"host_id\") }\n")},
		},
		"slog.String disallowed key": {
			"internal/push/log.go": {Data: []byte("package push\n\nimport \"log/slog\"\nfunc f(s *Service, tok string) { s.options.Logger.Info(\"push.delivered\", slog.String(\"expo_token\", tok)) }\n")},
		},
		"logger.With disallowed key": {
			"internal/relay/log.go": {Data: []byte("package relay\n\nfunc f(s *Server, k string) { _ = s.logger.With(\"proof\", k) }\n")},
		},
		"LogAttrs disallowed key": {
			"internal/relay/log.go": {Data: []byte("package relay\n\nimport \"log/slog\"\nfunc f(s *Server, ip string) { s.logger.LogAttrs(nil, slog.LevelInfo, \"relay.host_online\", slog.String(\"remote_addr\", ip)) }\n")},
		},
	}
	for name, fixture := range cases {
		_, violations, err := checkRelaySlogConventions(fixture)
		if err != nil {
			t.Fatal(err)
		}
		if len(violations) == 0 {
			t.Fatalf("%s: expected at least one violation, got none", name)
		}
	}

	allowed := fstest.MapFS{
		"internal/relay/ok.go": {Data: []byte(`package relay

import "log/slog"

func f(s *Server) {
	s.logger.Info("relay.splice_closed",
		"host_id", "h",
		"conn", "c",
		"bytes_to_host", 1,
		"bytes_to_phone", 2,
		"phone_close_code", 1000,
		"host_close_code", 1000,
		"duration_ms", 10,
	)
	s.logger.Warn("relay.rate_limited", "route", "host")
	s.logger.Info("relay.host_online", slog.String("host_id", "h"), "replaced", false, "spares", true)
}
`)},
		"internal/push/ok.go": {Data: []byte(`package push

func f(s *Service, err error) {
	s.options.Logger.Warn("push.delivery_failed", "error", err)
	s.options.Logger.Info("push.delivered", "kind", "message")
}
`)},
		"internal/relay/ok_test.go": {Data: []byte("package relay\n\nfunc f(s *Server) { s.logger.Info(\"anything\", \"token\", \"x\") }\n")},
	}
	callsByPkg, violations, err := checkRelaySlogConventions(allowed)
	if err != nil || len(violations) > 0 {
		t.Fatalf("allowed Relay logs reported: violations=%v err=%v", violations, err)
	}
	if callsByPkg["internal/relay"] != 3 || callsByPkg["internal/push"] != 2 {
		t.Fatalf("checked calls=%v, want relay=3 push=2", callsByPkg)
	}
}

func checkRelayStatelessAndConfigEnv(root fs.FS) (int, []string, error) {
	var violations []string
	filesScanned := 0
	fset := token.NewFileSet()
	err := walkRelayGoFiles(root, []string{"cmd", "internal"}, func(name string, data []byte) error {
		filesScanned++
		file, err := parser.ParseFile(fset, name, data, 0)
		if err != nil {
			return err
		}
		for _, spec := range file.Imports {
			pkgPath, err := strconv.Unquote(spec.Path.Value)
			if err != nil {
				continue
			}
			if pkgPath == "database/sql" || strings.Contains(pkgPath, "pgx") {
				violations = append(violations, fmt.Sprintf("%s: Relay must stay stateless and must not import %q", fset.Position(spec.Pos()), pkgPath))
			}
		}
		osNames := relayImportedPackageNames(file, "os", "os")
		inConfig := strings.HasPrefix(name, "internal/config/")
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
			if relayForbiddenFSWrites[sel.Sel.Name] {
				violations = append(violations, fmt.Sprintf("%s: Relay must stay stateless and must not call %s.%s", fset.Position(call.Pos()), ident.Name, sel.Sel.Name))
			}
			if !inConfig && (sel.Sel.Name == "Getenv" || sel.Sel.Name == "LookupEnv") {
				violations = append(violations, fmt.Sprintf("%s: %s.%s outside internal/config; read RELAY_* only in internal/config", fset.Position(call.Pos()), ident.Name, sel.Sel.Name))
			}
			return true
		})
		return nil
	})
	sort.Strings(violations)
	return filesScanned, violations, err
}

func checkRelaySlogConventions(root fs.FS) (map[string]int, []string, error) {
	var violations []string
	callsByPkg := map[string]int{}
	fset := token.NewFileSet()
	dirs := []string{"internal/relay", "internal/push"}
	err := walkRelayGoFiles(root, dirs, func(name string, data []byte) error {
		pkgDir := path.Dir(name)
		policy, ok := relayLogPolicies[pkgDir]
		if !ok {
			return nil
		}
		file, err := parser.ParseFile(fset, name, data, 0)
		if err != nil {
			return err
		}
		slogNames := relayImportedPackageNames(file, "log/slog", "slog")
		reported := map[token.Pos]bool{}
		addViolation := func(pos token.Pos, format string, args ...any) {
			if reported[pos] {
				return
			}
			reported[pos] = true
			violations = append(violations, fmt.Sprintf("%s: %s", fset.Position(pos), fmt.Sprintf(format, args...)))
		}
		var checkAttrExpr func(expr ast.Expr) bool
		checkAttrExpr = func(expr ast.Expr) bool {
			switch node := expr.(type) {
			case *ast.CallExpr:
				sel, ok := node.Fun.(*ast.SelectorExpr)
				if !ok {
					return false
				}
				ident, ok := sel.X.(*ast.Ident)
				if !ok || !slogNames[ident.Name] || !relaySlogAttrConstructors[sel.Sel.Name] {
					return false
				}
				if len(node.Args) == 0 {
					addViolation(node.Pos(), "slog.%s missing key argument", sel.Sel.Name)
					return true
				}
				key, ok := relayStringLiteral(node.Args[0])
				if !ok {
					addViolation(node.Args[0].Pos(), "slog.%s key must be a string literal in %s allowlist", sel.Sel.Name, pkgDir)
				} else if !policy.allowedKeys[key] {
					addViolation(node.Args[0].Pos(), "slog attribute key %q is not in %s allowlist", key, pkgDir)
				}
				if sel.Sel.Name == "Group" && len(node.Args) > 1 {
					checkRelayKVArgs(node.Args[1:], pkgDir, policy, addViolation, checkAttrExpr)
				}
				return true
			case *ast.CompositeLit:
				sel, ok := node.Type.(*ast.SelectorExpr)
				if !ok {
					return false
				}
				ident, ok := sel.X.(*ast.Ident)
				if !ok || !slogNames[ident.Name] || sel.Sel.Name != "Attr" {
					return false
				}
				foundKey := false
				for _, elt := range node.Elts {
					kv, ok := elt.(*ast.KeyValueExpr)
					if !ok {
						continue
					}
					field, ok := kv.Key.(*ast.Ident)
					if !ok || field.Name != "Key" {
						continue
					}
					foundKey = true
					key, ok := relayStringLiteral(kv.Value)
					if !ok {
						addViolation(kv.Value.Pos(), "slog.Attr Key must be a string literal in %s allowlist", pkgDir)
					} else if !policy.allowedKeys[key] {
						addViolation(kv.Value.Pos(), "slog attribute key %q is not in %s allowlist", key, pkgDir)
					}
				}
				if !foundKey {
					addViolation(node.Pos(), "slog.Attr must specify an allowlisted literal Key")
				}
				return true
			}
			return false
		}
		ast.Inspect(file, func(node ast.Node) bool {
			switch n := node.(type) {
			case *ast.CompositeLit:
				checkAttrExpr(n)
			case *ast.CallExpr:
				if checkAttrExpr(n) {
					return true
				}
				sel, ok := n.Fun.(*ast.SelectorExpr)
				if !ok || !isRelayLoggerReceiver(sel.X, slogNames) {
					return true
				}
				spec, ok := relaySlogMethods[sel.Sel.Name]
				if !ok {
					return true
				}
				callsByPkg[pkgDir]++
				if spec.hasMessage {
					if len(n.Args) <= spec.msgIndex {
						addViolation(n.Pos(), "logger.%s missing event message", sel.Sel.Name)
						return true
					}
					msg, ok := relayStringLiteral(n.Args[spec.msgIndex])
					if !ok {
						addViolation(n.Args[spec.msgIndex].Pos(), "logger.%s event name must be a %q-prefixed string literal", sel.Sel.Name, policy.eventPrefix)
					} else if !strings.HasPrefix(msg, policy.eventPrefix) || len(msg) == len(policy.eventPrefix) {
						addViolation(n.Args[spec.msgIndex].Pos(), "logger.%s event %q must start with %q", sel.Sel.Name, msg, policy.eventPrefix)
					}
				}
				if len(n.Args) <= spec.attrStart {
					return true
				}
				attrArgs := n.Args[spec.attrStart:]
				if spec.attrsOnly {
					for _, arg := range attrArgs {
						if !checkAttrExpr(arg) {
							addViolation(arg.Pos(), "logger.%s argument must be a literal slog.Attr in %s allowlist", sel.Sel.Name, pkgDir)
						}
					}
					return true
				}
				checkRelayKVArgs(attrArgs, pkgDir, policy, addViolation, checkAttrExpr)
			}
			return true
		})
		return nil
	})
	sort.Strings(violations)
	return callsByPkg, violations, err
}

func checkRelayKVArgs(
	args []ast.Expr,
	pkgDir string,
	policy relayLogPolicy,
	addViolation func(token.Pos, string, ...any),
	checkAttrExpr func(ast.Expr) bool,
) {
	for i := 0; i < len(args); {
		if checkAttrExpr(args[i]) {
			i++
			continue
		}
		key, ok := relayStringLiteral(args[i])
		if !ok {
			addViolation(args[i].Pos(), "slog attribute key must be a string literal in %s allowlist", pkgDir)
		} else if !policy.allowedKeys[key] {
			addViolation(args[i].Pos(), "slog attribute key %q is not in %s allowlist", key, pkgDir)
		}
		if i+1 >= len(args) {
			addViolation(args[i].Pos(), "slog attribute key is missing its value")
			break
		}
		i += 2
	}
}

func walkRelayGoFiles(root fs.FS, dirs []string, visit func(name string, data []byte) error) error {
	for _, dir := range dirs {
		if _, err := fs.Stat(root, dir); err != nil {
			if os.IsNotExist(err) {
				continue
			}
			return err
		}
		err := fs.WalkDir(root, dir, func(name string, entry fs.DirEntry, err error) error {
			if err != nil || entry.IsDir() {
				return err
			}
			base := path.Base(name)
			if !strings.HasSuffix(base, ".go") || strings.HasSuffix(base, "_test.go") {
				return nil
			}
			data, err := fs.ReadFile(root, name)
			if err != nil {
				return err
			}
			return visit(name, data)
		})
		if err != nil {
			return err
		}
	}
	return nil
}

func isRelayLoggerReceiver(expr ast.Expr, slogNames map[string]bool) bool {
	switch node := expr.(type) {
	case *ast.Ident:
		return slogNames[node.Name] || strings.Contains(strings.ToLower(node.Name), "log")
	case *ast.SelectorExpr:
		return strings.Contains(strings.ToLower(node.Sel.Name), "log")
	case *ast.CallExpr:
		sel, ok := node.Fun.(*ast.SelectorExpr)
		if !ok {
			return false
		}
		if ident, ok := sel.X.(*ast.Ident); ok && slogNames[ident.Name] && (sel.Sel.Name == "Default" || sel.Sel.Name == "With") {
			return true
		}
		return (sel.Sel.Name == "With" || sel.Sel.Name == "WithGroup") && isRelayLoggerReceiver(sel.X, slogNames)
	}
	return false
}

func relayImportedPackageNames(file *ast.File, importPath, defaultName string) map[string]bool {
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

func relayStringLiteral(node ast.Node) (string, bool) {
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

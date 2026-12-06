package computercli

import (
	"fmt"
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

const daemonModulePrefix = "github.com/simplexai-labs/linger/apps/computer/local-daemon/"

// forbiddenComputerCLIImports names internal packages that internal/computercli
// must never depend on; CLI commands operate over shared config, provider
// discovery, and the control client without pulling in daemon internals.
var forbiddenComputerCLIImports = []string{
	daemonModulePrefix + "internal/daemon",
	daemonModulePrefix + "internal/selfupdate",
}

func checkComputerCLIBoundary(root fs.FS) (int, []string, error) {
	var scanned int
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
		file, err := parser.ParseFile(fset, name, data, parser.ImportsOnly)
		if err != nil {
			return fmt.Errorf("parse %s: %w", name, err)
		}
		scanned++
		for _, imp := range file.Imports {
			importPath, err := strconv.Unquote(imp.Path.Value)
			if err != nil {
				return fmt.Errorf("unquote import in %s: %w", name, err)
			}
			for _, forbidden := range forbiddenComputerCLIImports {
				if importPath == forbidden || strings.HasPrefix(importPath, forbidden+"/") {
					line := fset.Position(imp.Pos()).Line
					violations = append(violations, fmt.Sprintf("%s:%d: internal/computercli must not import %s", name, line, importPath))
				}
			}
		}
		return nil
	})
	return scanned, violations, err
}

func TestComputerCLIBoundaryRealTree(t *testing.T) {
	scanned, violations, err := checkComputerCLIBoundary(os.DirFS("."))
	if err != nil {
		t.Fatal(err)
	}
	if scanned == 0 {
		t.Fatal("boundary scan found no non-test .go files in internal/computercli")
	}
	if len(violations) > 0 {
		t.Fatalf("internal/computercli boundary violations:\n%s", strings.Join(violations, "\n"))
	}
}

func TestComputerCLIBoundaryRules(t *testing.T) {
	cases := []struct {
		name  string
		files fstest.MapFS
		want  string
	}{
		{
			name: "allowed shared imports pass",
			files: fstest.MapFS{
				"cli.go": {Data: []byte(`package computercli

import (
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computerconfig"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/control"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
)
`)},
			},
		},
		{
			name: "test files are ignored",
			files: fstest.MapFS{
				"cli.go": {Data: []byte("package computercli\n")},
				"cli_test.go": {Data: []byte(`package computercli

import (
	_ "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/daemon"
	_ "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/selfupdate"
)
`)},
			},
		},
		{
			name: "importing internal/daemon fails",
			files: fstest.MapFS{
				"bad_daemon.go": {Data: []byte(`package computercli

import "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/daemon"
`)},
			},
			want: "bad_daemon.go:3: internal/computercli must not import " + daemonModulePrefix + "internal/daemon",
		},
		{
			name: "importing internal/daemon subpackage fails",
			files: fstest.MapFS{
				"bad_daemon_sub.go": {Data: []byte(`package computercli

import "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/daemon/redact"
`)},
			},
			want: "bad_daemon_sub.go:3: internal/computercli must not import " + daemonModulePrefix + "internal/daemon/redact",
		},
		{
			name: "importing internal/selfupdate fails",
			files: fstest.MapFS{
				"bad_selfupdate.go": {Data: []byte(`package computercli

import "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/selfupdate"
`)},
			},
			want: "bad_selfupdate.go:3: internal/computercli must not import " + daemonModulePrefix + "internal/selfupdate",
		},
		{
			name: "importing internal/selfupdate subpackage fails",
			files: fstest.MapFS{
				"bad_selfupdate_sub.go": {Data: []byte(`package computercli

import "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/selfupdate/sub"
`)},
			},
			want: "bad_selfupdate_sub.go:3: internal/computercli must not import " + daemonModulePrefix + "internal/selfupdate/sub",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, violations, err := checkComputerCLIBoundary(tc.files)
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

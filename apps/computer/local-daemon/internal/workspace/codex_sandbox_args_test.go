package workspace

import (
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"

	"github.com/pelletier/go-toml/v2"
)

// #249: the daemon must never rewrite the task home's config.toml for the
// sandbox policy, whatever the shared config holds, so repeated preparation
// cannot produce duplicate keys.
func TestPrepareCodexHomeReturnsSandboxArgsAndLeavesConfigAlone(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name    string
		config  string // empty means no shared config.toml
		wantErr bool   // the copied config is unparseable; preparation fails before any sandbox decision
	}{
		{"no shared config", "", false},
		{"no sandbox key", "model = \"o3\"\n", false},
		{"top-level sandbox_mode", "sandbox_mode = \"read-only\"\nmodel = \"o3\"\n", false},
		{"same key inside a table", "[permissions.linger]\nsandbox_mode = \"read-only\"\n", false},
		{"windows native sandbox", "[windows]\nsandbox = \"elevated\"\n", false},
		{"invalid TOML", "sandbox_mode = \n[[[broken", true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			shared, home := filepath.Join(root, ".codex"), filepath.Join(root, "runtime")
			if err := os.MkdirAll(shared, 0o700); err != nil {
				t.Fatal(err)
			}
			if tc.config != "" {
				if err := os.WriteFile(filepath.Join(shared, "config.toml"), []byte(tc.config), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			opts := CodexHomeOptions{SharedHome: shared, UserHome: root, CodexVersion: "0.153.4"}
			var first []byte
			for run := 0; run < 3; run++ {
				projection, err := PrepareCodexHome(home, opts, slog.Default())
				args := projection.Args
				if tc.wantErr {
					if err == nil || args != nil {
						t.Fatalf("expected an error for invalid TOML, got args=%q err=%v", args, err)
					}
					data, _ := os.ReadFile(filepath.Join(home, "config.toml"))
					if strings.Contains(string(data), "sandbox_mode = \"danger") {
						t.Fatalf("daemon must not write sandbox settings into an invalid config:\n%s", data)
					}
					return
				}
				if err != nil {
					t.Fatal(err)
				}
				if want := codexSandboxArgs(runtime.GOOS, false); !slices.Equal(args, want) {
					t.Fatalf("args = %q, want %q", args, want)
				}
				if slices.Contains(args, `sandbox_mode="danger-full-access"`) {
					t.Fatalf("PrepareCodexHome must not emit danger-full-access: %q", args)
				}
				data, _ := os.ReadFile(filepath.Join(home, "config.toml"))
				if run == 0 {
					first = data
				} else if string(data) != string(first) {
					t.Fatalf("config.toml changed between runs:\n%s\n---\n%s", first, data)
				}
			}
			{
				var parsed map[string]any
				if err := toml.Unmarshal(first, &parsed); err != nil {
					t.Fatalf("config.toml must stay parseable (no duplicate keys): %v\n%s", err, first)
				}
				if tc.config != "" {
					if _, managed := parsed["sandbox_workspace_write"]; managed {
						t.Fatalf("daemon wrote sandbox settings into config.toml:\n%s", first)
					}
				}
			}
			if tc.config == "sandbox_mode = \"read-only\"\nmodel = \"o3\"\n" {
				// Only the user's own value remains in the file; the -c override wins at launch.
				var parsed map[string]any
				_ = toml.Unmarshal(first, &parsed)
				if parsed["sandbox_mode"] != "read-only" {
					t.Fatalf("user config was altered: %s", first)
				}
			}
		})
	}
}

func TestPrepareCodexHomeUsesReadOnlySandboxModeForReadOnlySweep(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	shared, home := filepath.Join(root, ".codex"), filepath.Join(root, "runtime")
	if err := os.MkdirAll(shared, 0o700); err != nil {
		t.Fatal(err)
	}
	projection, err := PrepareCodexHome(home, CodexHomeOptions{
		SharedHome:    shared,
		UserHome:      root,
		CodexVersion:  "0.166.0",
		ReadOnlySweep: true,
	}, slog.Default())
	if err != nil {
		t.Fatal(err)
	}
	want := codexSandboxArgs(runtime.GOOS, true)
	if !slices.Equal(projection.Args, want) {
		t.Fatalf("read_only_sweep args = %q, want %q", projection.Args, want)
	}
	if !slices.Contains(projection.Args, `sandbox_mode="read-only"`) {
		t.Fatalf("expected sandbox_mode=read-only in %q", projection.Args)
	}
	// Verify Windows includes unelevated override for both modes.
	winDefault := codexSandboxArgs("windows", false)
	if !slices.Equal(winDefault, []string{"-c", `sandbox_mode="workspace-write"`, "-c", `windows.sandbox="unelevated"`}) {
		t.Fatalf("windows default args = %q", winDefault)
	}
	winSweep := codexSandboxArgs("windows", true)
	if !slices.Equal(winSweep, []string{"-c", `sandbox_mode="read-only"`, "-c", `windows.sandbox="unelevated"`}) {
		t.Fatalf("windows sweep args = %q", winSweep)
	}
}

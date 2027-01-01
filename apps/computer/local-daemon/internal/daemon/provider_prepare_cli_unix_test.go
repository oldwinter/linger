//go:build !windows

package daemon

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/mcpproxy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process/sandbox"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

func TestProviderPrepareColdCLI(t *testing.T) {
	for _, kind := range []string{"claude", "pi"} {
		t.Run(kind, func(t *testing.T) {
			f := newJoinProviderFixture(t, kind)
			d := f.daemon
			d.openMCPProxies = mcpproxy.Open
			d.cliCredentials = seededCLICredentials(t)
			spec := f.spec
			spec.Prompt, spec.MCPRelays = "hello", json.RawMessage(`[]`)
			// The CLI belongs to the Context View, even with a separate working directory.
			spec.CLIWorkspaceDirectory = t.TempDir()
			cli := filepath.Join(spec.ContextWorkspaceDir(), ".teamhub", "cli")
			spec.Environment["TEAMHUB_CONFIG"] = filepath.Join(cli, "config.json")
			spec.Environment["TEAMHUB_PROFILE"] = "runtime"
			d.operationResolver = joinProviderResolver{spec: spec}
			var profiles []native.Profile
			d.executor.NewBackend = func(name string, profile native.Profile) (native.Runtime, error) {
				profiles = append(profiles, profile)
				return native.Open(name, profile)
			}
			if err := os.WriteFile(f.release, nil, 0o600); err != nil {
				t.Fatal(err)
			}
			session := map[string]any{"provider": kind, "sessionId": joinClaudeSession, "lingerMaterialized": false}
			runtimeSpec := map[string]string{"type": kind}
			prepare := providerPrepareCommand("cold-cli")
			prepare.RuntimeType = kind
			prepare.Payload = mustJSON(map[string]any{"prepare_id": "cold-cli", "runtime": runtimeSpec, "session": session})
			if err := d.handleProviderPrepare(t.Context(), f.stream, prepare); err != nil {
				t.Fatal(err)
			}
			if payload := waitForProviderPrepared(t, f.stream, "cold-cli"); payload["outcome"] != "ready" {
				t.Fatalf("prepare = %v", payload)
			}
			if entries, err := os.ReadDir(cli); err != nil || len(entries) != 0 {
				t.Errorf("prepare must reserve only the empty CLI directory: %v, %v", entries, err)
			}

			start := startFromPrepare(prepareCommand("run-cold-cli"))
			start.RuntimeType = kind
			start.Payload = mustJSON(map[string]any{
				"kind": "run.start", "runtime": runtimeSpec, "session": session,
				"input":           map[string]string{"type": "text", "text": "hello"},
				"cli_run_context": map[string]any{"run_id": "run_one", "scope": map[string]string{"kind": "room", "id": "room-1"}},
				"run_resources":   map[string]any{"mcp_servers": []any{}},
			})
			if err := d.handleOperationStart(t.Context(), f.stream, start); err != nil {
				t.Fatal(err)
			}
			if terminal := f.waitForTerminal(t); terminal.Type != protocol.EventOperationCompleted {
				t.Fatalf("terminal=%s payload=%s", terminal.Type, terminal.Payload)
			}
			d.WaitForOperations()
			// Adoption checks the full resident sandbox fingerprint, including
			// all persistent roots but excluding each Operation's own temp dir.
			if got := f.launches(t); got != 1 {
				t.Errorf("spawns = %d, want the first Run to adopt the prepared process", got)
			}
			if len(profiles) != 2 || profiles[0].SandboxPolicy == nil || profiles[1].SandboxPolicy == nil {
				t.Fatal("expected sandbox policies for prepare and run.start")
			}
			pre, run := profiles[0].SandboxPolicy, profiles[1].SandboxPolicy
			wantCLISealed := runtime.GOOS != "linux"
			if slices.Contains(pre.ReadOnlyPaths, cli) != wantCLISealed || !slices.Equal(pre.ReadOnlyPaths, run.ReadOnlyPaths) {
				t.Fatalf("CLI seal mismatch (goos=%s wantSealed=%v): prepare=%v run=%v", runtime.GOOS, wantCLISealed, pre.ReadOnlyPaths, run.ReadOnlyPaths)
			}
			if runtime.GOOS == "darwin" {
				// Apply the prestart policy to the now-populated directory. Confirm
				// the parent remains writable while the CLI token stays read-only.
				cmd := exec.CommandContext(t.Context(), "/bin/sh", "-c",
					`test -s "$1/cli/token" && touch "$1/probe" && ! touch "$1/cli/probe"`, "sh", filepath.Dir(cli))
				if _, err := sandbox.Apply(cmd, *pre, profiles[0].SandboxApplyOptions); err != nil {
					t.Fatal(err)
				}
				if output, err := cmd.CombinedOutput(); err != nil {
					t.Fatalf("CLI protection probe failed: %s (%v)", output, err)
				}
			}
		})
	}
}

func TestProviderPrepareCLIDirectoryGuards(t *testing.T) {
	for _, tc := range []struct {
		name, link        string
		noCLI, parkedOnly bool
	}{
		{name: "no CLI", noCLI: true},
		{name: "parked compose", parkedOnly: true},
		{name: "linked parent", link: ".teamhub"},
		{name: "linked CLI", link: ".teamhub/cli"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newJoinProviderFixture(t, "codex")
			spec := f.spec
			root, outside := spec.ContextWorkspaceDir(), t.TempDir()
			if !tc.noCLI {
				spec.Environment["TEAMHUB_CONFIG"] = filepath.Join(root, ".teamhub", "cli", "config.json")
			}
			if tc.link != "" {
				link := filepath.Join(root, tc.link)
				if err := os.MkdirAll(filepath.Dir(link), 0o700); err != nil {
					t.Fatal(err)
				}
				if err := os.Symlink(outside, link); err != nil {
					t.Fatal(err)
				}
			}
			f.daemon.operationResolver = joinProviderResolver{spec: spec}
			cmd := providerPrepareCommand("guard")
			var request providerPrepareRequest
			if err := json.Unmarshal(cmd.Payload, &request); err != nil {
				t.Fatal(err)
			}
			_, outcome, reason := f.daemon.resolveProviderPrepareSpec(t.Context(), cmd, request, tc.parkedOnly)
			if tc.link != "" {
				if outcome != "not_eligible" {
					t.Fatalf("linked CLI accepted: %q %q", outcome, reason)
				}
				if entries, err := os.ReadDir(outside); err != nil || len(entries) != 0 {
					t.Fatalf("link target changed: %v, %v", entries, err)
				}
			} else if _, err := os.Lstat(filepath.Join(root, ".teamhub")); outcome != "" || !os.IsNotExist(err) {
				t.Fatalf("expected a read-only resolve, got %q %q, .teamhub: %v", outcome, reason, err)
			}
		})
	}
}

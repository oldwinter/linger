//go:build darwin

package native

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process/sandbox"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

func TestP0CodexSweepStartFailure(t *testing.T) {
	t.Parallel()
	const private = "open:/Users/fixture-user/Library/Application Support/hidden-home/private.db " +
		"stat:/Volumes/Secret Drive/hidden-volume/config secret=fixture-token"
	for _, tc := range []struct {
		name, want         string
		attempts, launches int
	}{
		{"first", "could not start", 1, 0},
		{"retry", "could not restart", 2, 1},
		{"changed-id", "could not restart", 2, 1},
		{"init-exit", "exited while initializing", 1, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			fake := newCodexFake(t, nil, map[string]string{"FAKE_STALL": "initialize"})
			root, err := filepath.EvalSymlinks(fake.root)
			if err != nil {
				t.Fatal(err)
			}
			id := workspace.RuntimeHomeIdentity{TenantID: "tenant", OwnerActorID: "owner", AgentID: "agent", ScopeID: "scope", ProviderType: "codex"}
			home, err := workspace.PrepareCodexRuntimeHomeForMode(t.Context(), filepath.Join(root, "homes"), fake.home, id, "0.180.0", true, nil, root)
			if err != nil {
				t.Fatal(err)
			}
			defer closeSweepResource(t, home)
			base := filepath.Join(root, "temp")
			temp, err := workspace.PrepareOperationTemp(base)
			if err != nil {
				t.Fatal(err)
			}
			defer closeSweepResource(t, temp)
			fake.launches = filepath.Join(temp.Path, "launches")
			fake.env["FAKE_LAUNCHES"] = fake.launches
			fake.env["FAKE_LOG"] = filepath.Join(temp.Path, "requests")
			fake.env["CODEX_HOME"], fake.env["TMPDIR"] = home.Path, temp.Path
			switch tc.name {
			case "changed-id":
				// The fake appends argv to this file before stalling. A changed
				// ID must fail revalidation before the retry can spawn.
				fake.env["FAKE_ARGV"] = filepath.Join(home.Path, "installation_id")
			case "init-exit":
				delete(fake.env, "FAKE_STALL")
				fake.env["FAKE_MODES"], fake.env["FAKE_STDERR"] = "init_exit17", private
			}
			var log codexTestLog
			policy := sandbox.ReadOnlySweepPolicy(root, fake.dir, temp.Path, home.Path)
			attempts := 0
			profile := Profile{
				Program: fake.program, Env: fake.env, AgentID: id.AgentID, ContextKey: id.ScopeID, Logger: log.logger(),
				TempBase: base, SandboxPolicy: &policy, SandboxApplyOptions: sandbox.ApplyOptions{RequireEnforcement: true},
				RetainProcessTemp: func() (func() error, error) {
					attempts++
					if attempts == tc.attempts && (tc.name == "first" || tc.name == "retry") {
						return nil, errors.New(private)
					}
					return temp.Retain()
				},
			}
			spec := fake.sweepSpec()
			spec.RuntimeHome = home.Path
			spec.StartupBudget = time.Second
			out, _ := codexDrain(t, newCodexRuntime(profile), "no action", spec)
			if out.Status != statusFailed || out.ExitUnconfirmed || !strings.Contains(out.PublicDetail, tc.want) {
				t.Fatal("expected an explicit, safe failure")
			}
			if attempts != tc.attempts || fake.launchCount() != tc.launches || out.ExitConfirmed != (tc.launches > 0) {
				t.Fatalf("attempts=%d launches=%d confirmed=%t", attempts, fake.launchCount(), out.ExitConfirmed)
			}
			if tc.name == "init-exit" && (out.Diagnostics.ExitCode == nil || *out.Diagnostics.ExitCode != 17) {
				t.Fatal("lost structured process exit")
			}
			for _, marker := range []string{"fixture-user", "hidden-home", "hidden-volume", "fixture-token", "sk-live-", "Secret Drive"} {
				if strings.Contains(out.Error+out.PublicDetail+log.String(), marker) {
					t.Fatal("private launch failure reached a log or public result")
				}
			}
			if err := temp.Close(); err != nil {
				t.Fatal(err)
			}
			if _, err := os.Lstat(temp.Path); !errors.Is(err, os.ErrNotExist) {
				t.Fatal("operation temp still leased")
			}
		})
	}
}

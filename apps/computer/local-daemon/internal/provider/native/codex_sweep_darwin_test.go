//go:build darwin

package native

import (
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process/sandbox"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

func closeSweepResource(t *testing.T, resource io.Closer) {
	t.Helper()
	if err := resource.Close(); err != nil {
		t.Error(err)
	}
}

func TestP0CodexSweepOperationLifetime(t *testing.T) {
	t.Parallel()
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	shared, homes, temps := filepath.Join(root, "source"), filepath.Join(root, "homes"), filepath.Join(root, "tmp")
	if err := os.Mkdir(shared, 0o700); err != nil {
		t.Fatal(err)
	}
	identity := workspace.RuntimeHomeIdentity{TenantID: "tenant", OwnerActorID: "owner", AgentID: "agent", ScopeID: "scope", ProviderType: "codex"}
	prepare := func(id workspace.RuntimeHomeIdentity, sweep bool) (*workspace.RuntimeHome, error) {
		return workspace.PrepareCodexRuntimeHomeForMode(t.Context(), homes, shared, id, "0.180.0", sweep, nil, root)
	}
	normal, err := prepare(identity, false)
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"installation_id", "sessions/previous", "state_5.sqlite"} {
		if err := os.WriteFile(filepath.Join(normal.Path, name), []byte("original"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := normal.Close(); err != nil {
		t.Fatal(err)
	}
	home, err := prepare(identity, true)
	if err != nil {
		t.Fatal(err)
	}
	defer closeSweepResource(t, home)
	for _, sweep := range []bool{false, true} {
		if second, err := prepare(identity, sweep); !errors.Is(err, workspace.ErrRuntimeHomeInUse) {
			_ = second.Close()
			t.Fatalf("lost the original ScopeID lease (sweep=%t): %v", sweep, err)
		}
	}
	peer := identity
	peer.ScopeID = "other"
	other, err := prepare(peer, true)
	if err != nil {
		t.Fatal(err)
	}
	defer closeSweepResource(t, other)
	if home.Path == normal.Path || home.Path == other.Path {
		t.Fatal("sweep reused a projection")
	}
	if _, err := workspace.PruneRuntimeHomes(homes, workspace.RuntimeHomePruneOptions{}, nil); err != nil {
		t.Fatal(err)
	}
	if got := workspace.CodexSweepScopePath(home.Path, identity.AgentID, identity.ScopeID); got != normal.Path {
		t.Fatal("lost the leased scope during pruning")
	}
	temp, err := workspace.PrepareOperationTemp(temps)
	if err != nil {
		t.Fatal(err)
	}
	defer closeSweepResource(t, temp)
	fake := newCodexFake(t, []codexFakeTurn{{Status: "completed", Items: []map[string]any{codexAgentMessage("m", "NO_ACTION", nil)}}}, nil)
	fake.home = home.Path
	fake.log = filepath.Join(temp.Path, "requests")
	fake.env["CODEX_HOME"], fake.env["TMPDIR"] = home.Path, temp.Path
	fake.env["FAKE_LOG"], fake.env["FAKE_ARGV"] = fake.log, filepath.Join(temp.Path, "args")
	fake.env["FAKE_LAUNCHES"] = filepath.Join(temp.Path, "launches")
	base := sandbox.ReadOnlySweepPolicy(root, fake.dir, temp.Path, home.Path)
	profile := Profile{Program: fake.program, Env: fake.env, ContextKey: identity.ScopeID, AgentID: identity.AgentID,
		Logger: slog.New(slog.DiscardHandler), TempBase: temps, RetainProcessTemp: temp.Retain,
		SandboxPolicy: &base, SandboxApplyOptions: sandbox.ApplyOptions{RequireEnforcement: true}}
	spec := fake.sweepSpec()
	spec.Title = "sweep"
	spec.RuntimeHome = home.Path
	spec.AgentArgs = []string{"-c", `sqlite_home="/untrusted"`}
	for _, mutate := range []func(*Profile){
		func(p *Profile) { p.ContextKey = "" },
		func(p *Profile) { p.ContextKey = peer.ScopeID },
		func(p *Profile) { p.AgentID = "different-agent" },
		func(p *Profile) { p.SandboxPolicy = nil },
		func(p *Profile) { p.TempBase = root },
		func(p *Profile) { p.RetainProcessTemp = nil },
		func(p *Profile) { p.SandboxApplyOptions.RequireEnforcement = false },
	} {
		invalid := profile
		mutate(&invalid)
		if _, err := codexSweepProfile(invalid, spec); err == nil {
			t.Fatal("unmanaged profile accepted")
		}
		assertSweepRejected(t, invalid, spec)
	}
	outcome, _ := codexDrain(t, newCodexRuntime(profile), "no action", spec)
	if outcome.Status != statusCompleted || outcome.Output != "NO_ACTION" || !outcome.ExitConfirmed || outcome.Parked {
		t.Fatalf("sweep completion: %+v", outcome)
	}
	requests := fake.requests("thread/start")
	if len(requests) != 1 || fake.count("thread/name/set") != 0 {
		t.Fatalf("thread starts: %d", len(requests))
	}
	params := requests[0]["params"].(map[string]any)
	if params["ephemeral"] != true || params["persistExtendedHistory"] != nil || params["sandbox"] != "read-only" {
		t.Fatalf("sweep thread parameters: %v", params)
	}
	args, err := os.ReadFile(fake.env["FAKE_ARGV"])
	if err != nil || strings.LastIndex(string(args), "sqlite_home=") <= 0 ||
		strings.LastIndex(string(args), "sqlite_home=") != strings.LastIndex(string(args), fmt.Sprintf("sqlite_home=%q\x00", temp.Path)) {
		t.Fatalf("SQLite override did not win: %v %q", err, args)
	}
	if base.HasSweepInstallationID() {
		t.Fatal("mutated the reusable base policy")
	}
	if err := temp.Close(); err != nil {
		t.Fatal(err)
	}
	if err := home.Close(); err != nil {
		t.Fatal(err)
	}
	for _, dir := range []string{home.Path, temp.Path} {
		if _, err := os.Lstat(dir); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("operation files retained: %v", err)
		}
	}
	retry, err := prepare(identity, true)
	if err != nil {
		t.Fatal(err)
	}
	if retry.Path == home.Path {
		t.Fatal("another sweep inherited a previous grant")
	}
	failedTemp, err := workspace.PrepareOperationTemp(temps)
	if err != nil {
		t.Fatal(err)
	}
	defer closeSweepResource(t, failedTemp)
	// Even an alias to the original, valid scoped location cannot be
	// adopted. Refuse it before spawning and release both leases on error.
	if err := os.Symlink(filepath.Join(normal.Path, "installation_id"), filepath.Join(retry.Path, "installation_id")); err != nil {
		t.Fatal(err)
	}
	profile.Env = map[string]string{"CODEX_HOME": retry.Path, "TMPDIR": failedTemp.Path}
	profile.RetainProcessTemp = failedTemp.Retain
	failedPolicy := sandbox.ReadOnlySweepPolicy(root, fake.dir, failedTemp.Path, retry.Path)
	profile.SandboxPolicy = &failedPolicy
	spec.RuntimeHome = retry.Path
	assertSweepRejected(t, profile, spec)
	if err := retry.Close(); err != nil {
		t.Fatal(err)
	}
	if err := failedTemp.Close(); err != nil {
		t.Fatal(err)
	}
	for _, dir := range []string{retry.Path, failedTemp.Path} {
		if _, err := os.Lstat(dir); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("failed sweep retained files: %v", err)
		}
	}
	reopened, err := prepare(identity, false)
	if err != nil {
		t.Fatal(err)
	}
	defer closeSweepResource(t, reopened)
	if reopened.Path != normal.Path {
		t.Fatal("normal session changed homes")
	}
	for _, name := range []string{"installation_id", "sessions/previous", "state_5.sqlite"} {
		if data, err := os.ReadFile(filepath.Join(reopened.Path, name)); err != nil || string(data) != "original" {
			t.Fatalf("modified normal %s: %v", name, err)
		}
	}
}

func assertSweepRejected(t *testing.T, profile Profile, spec RunSpec) {
	t.Helper()
	out, events := codexDrain(t, newCodexRuntime(profile), "no action", spec)
	if out.Status != statusFailed || !strings.Contains(out.PublicDetail, "private storage") ||
		out.Error != out.PublicDetail || len(events) != 0 || out.SessionID != "" || out.ExitConfirmed || out.ExitUnconfirmed {
		t.Fatal("expected a final storage rejection without a process or events")
	}
}

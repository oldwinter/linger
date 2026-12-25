package provider

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	ws "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

type loginChangeFixture struct {
	t         *testing.T
	bin, file string
	opts      DiscoveryOptions
	executor  Executor
	now       time.Time
}

func newLoginChangeFixture(t *testing.T, fake string, script bool) *loginChangeFixture {
	bin, work := t.TempDir(), t.TempDir()
	installAntigravityLoginCLI(t, bin, script)
	env := map[string]string{"HOME": t.TempDir(), "PATH": bin, "ORCA_CLI_COMMAND": mockAntigravityKeychain(t, bin),
		"TEST_AGY_STORE_ACP": fake, "NATIVE_AGY_FAKE": "token-file", "TEST_AGY_STORE_TRACE": filepath.Join(work, "trace"), "AGY_FAKE_RECORD": filepath.Join(work, "requests")}
	f := &loginChangeFixture{t: t, bin: bin, now: time.Now(), file: filepath.Join(ws.AntigravityUserAppDataDir(env), "antigravity-oauth-token"),
		opts: DiscoveryOptions{Runtimes: []string{"antigravity"}, Environment: env, TempBase: t.TempDir(), Timeout: 8 * time.Second}}
	writeAntigravityTestFile(t, f.file, antigravityTransitionGrant("file"))
	f.security(44)
	clock := func() time.Time { return f.now }
	f.executor = Executor{RuntimeHomeRoot: t.TempDir(), TempBase: t.TempDir(), QuotaCooldown: NewQuotaCooldownTracker(clock), Now: clock}
	t.Cleanup(func() { _, _ = native.StopParkedResidentsForContext(t.Name()) })
	return f
}

func (f *loginChangeFixture) security(code int) {
	writeAntigravityTestFile(f.t, filepath.Join(f.bin, "security"), fmt.Sprintf("#!/bin/sh\nexit %d\n", code))
	ws.InvalidateAntigravityOrcaIdentityCache()
}

func (f *loginChangeFixture) discover() DiscoveryResult {
	f.t.Helper()
	res, err := Discover(f.t.Context(), f.opts)
	if err != nil || len(res.Diagnostics) != 1 || res.Diagnostics[0].Status != "ready" {
		f.t.Fatalf("discovery not ready: %v", err)
	}
	return res
}

func (f *loginChangeFixture) spec(d RuntimeDiagnostic) OperationSpec {
	return OperationSpec{Provider: d.Type, OperationKind: "run.start", TaskID: "turn", Prompt: "test", Model: "gemini-pro",
		Environment: f.opts.Environment, WorkingDirectory: filepath.Dir(f.opts.Environment["AGY_FAKE_RECORD"]),
		ExecutablePath: d.ExecutablePath, ExecutableOverride: d.ExecutableOverride,
		TenantID: "t", OwnerActorID: "o", AgentID: "a", ScopeID: f.t.Name(),
		AccountEmail: d.AccountEmail, AccountKeyHash: d.AccountKeyHash, AccountIdentityKnown: d.AccountIdentityKnown,
		AntigravityLoginSource: d.AntigravityLoginSource, AntigravityFileRetry: d.AntigravityFileRetry,
		AntigravityFileLogin: d.AntigravityFileLogin}
}

func (f *loginChangeFixture) prompts() int {
	data, _ := os.ReadFile(f.opts.Environment["AGY_FAKE_RECORD"])
	return bytes.Count(data, []byte("session/prompt"))
}
func (f *loginChangeFixture) turn(d RuntimeDiagnostic) (Result, int) {
	f.t.Helper()
	before := f.prompts()
	op, err := f.executor.Start(f.t.Context(), f.spec(d), func(context.Context, protocol.Event) error { return nil })
	if err != nil {
		f.t.Errorf("start: %v", err)
		return Result{}, 0
	}
	result := <-op.Result
	calls := f.prompts() - before
	f.t.Logf("status=%s failure=%s blocked=%t prompts=%d reported=%q", result.Status, result.FailureCode, result.CooldownBlocked, calls, result.AccountEmail)
	return result, calls
}

func TestAntigravityLoginAfterDiscovery(t *testing.T) {
	fake := buildAntigravityFakeBinary(t)
	for _, format := range []string{"legacy", "unified"} {
		t.Run("opaque/"+format, func(t *testing.T) {
			f := newLoginChangeFixture(t, fake, false)
			path := f.file
			if format == "unified" {
				if err := os.Remove(f.file); err != nil {
					t.Fatal(err)
				}
				path += "-unified"
			}
			writeAntigravityTestFile(t, path, "opaque-fixture")
			f.opts.Environment["NATIVE_AGY_FAKE"] = "turn"
			d := f.discover().Diagnostics[0]
			if d.AntigravityFileLogin.AccountKeyHash == "" || d.AccountEmail != "" {
				t.Fatal("missing opaque grant or unexpected public identity")
			}
			identified := d.AccountIdentityKnown && d.AccountKeyHash == d.AntigravityFileLogin.AccountKeyHash
			t.Logf("opaque %s scoped=%t", format, identified)
			if identified != (format == "unified") {
				t.Error("wrong discovery scope for untouched token")
			}
		})
	}
	for _, initial := range []string{"file", "first", "unknown", "partial"} {
		t.Run("independent/"+initial, func(t *testing.T) {
			f := newLoginChangeFixture(t, fake, initial != "file")
			var protected string
			switch initial {
			case "first":
				f.installIndependent(initial)
			case "unknown":
				protected = "opaque-fixture"
			case "partial":
				// The same email gains a subject. The hash changes, but there
				// is no evidence that the earlier grant belongs to another user.
				protected = `{"email":"second@example.com","refresh_token":"fixture"}`
			}
			if protected != "" {
				writeAntigravityTestFile(t, f.file, protected)
			}
			d := f.discover().Diagnostics[0]
			if r, n := f.turn(d); n != 1 || r.Status != "completed" {
				t.Fatal("first login failed")
			}
			if initial == "file" {
				if err := os.Remove(filepath.Join(f.bin, "agy")); err != nil {
					t.Fatal(err)
				}
				installAntigravityLoginCLI(t, f.bin, true)
			}
			f.installIndependent("second")
			next := f.discover().Diagnostics[0]
			if !next.AntigravityFileLogin.Independent || next.AccountEmail != "second@example.com" {
				t.Fatal("independent wrapper not discovered")
			}
			if protected != "" {
				before := f.prompts()
				_, err := f.executor.Start(t.Context(), f.spec(next), func(context.Context, protocol.Event) error { return nil })
				if !errors.Is(err, ws.ErrAntigravityLoginUnavailable) || f.prompts() != before {
					t.Fatalf("unknown grant not protected: %v", err)
				}
				home := f.home()
				data, err := os.ReadFile(filepath.Join(home, "antigravity-oauth-token"))
				if err != nil || string(data) != protected {
					t.Error("unknown grant was overwritten")
				}
				return
			}
			for range 2 {
				if r, n := f.turn(next); n != 1 || r.Status != "completed" {
					t.Error("confirmed login could not replace previous login")
				}
				if id, ok := ws.ReadAntigravityPublicIdentityInAppDataDir(f.home()); !ok || id.AccountKeyHash != next.AccountKeyHash {
					t.Error("wrapper used a different grant")
				}
			}
			f.opts.Environment["NATIVE_AGY_FAKE"] = "midturn-quota-429-after-text"
			if r, n := f.turn(next); n != 1 || r.FailureCode != "rate_limited" || r.AccountEmail != next.AccountEmail {
				t.Error("new wrapper quota not attributed")
			}
			if r, n := f.turn(next); n != 0 || !r.CooldownBlocked || r.AccountEmail != next.AccountEmail {
				t.Error("lost wrapper limit")
			}
		})
	}
	for _, target := range []string{"host", "file"} {
		for _, cool := range []string{"file", "host", "429"} {
			t.Run("challenged/"+target+"/"+cool, func(t *testing.T) {
				f := newLoginChangeFixture(t, fake, true)
				f.security(0)
				env := f.opts.Environment
				env["GEMINI_API_KEY"], env["NATIVE_AGY_FAKE"] = "fixture", "signed-out"
				if target == "file" {
					env["NATIVE_AGY_FAKE"] = "token-file"
					f.forceFile()
				}
				d := f.discover().Diagnostics[0]
				trace := env["TEST_AGY_STORE_TRACE"]
				data, _ := os.ReadFile(trace)
				selected := d.AntigravityLoginSource == ws.AntigravityStorageAPIKey && d.AntigravityFileRetry
				stage := "0"
				if target == "file" {
					selected = d.AntigravityLoginSource == ws.AntigravityStorageFileStore && !d.AntigravityFileRetry && d.AccountEmail == "file@example.com"
					stage = "1"
				}
				if !selected || !bytes.HasSuffix(data, []byte("01")) {
					t.Fatalf("unexpected login after file retry: %q %s", data, d.AntigravityLoginSource)
				}
				if err := os.Remove(trace); err != nil {
					t.Fatal(err)
				}
				env["TEST_AGY_RECHECK_TRACE"] = trace + ".rechecks"
				// Only a positive second OAuth handshake establishes file use.
				// The forwarder recovers on H before the next discovery.
				env["NATIVE_AGY_FAKE"] = "midturn-quota-429-after-text"
				if cool != "429" {
					env["NATIVE_AGY_FAKE"] = "turn"
				}
				q := f.executor.QuotaCooldown
				scope := func(name string) string {
					id, _ := ws.ParseAntigravityPublicIdentity([]byte(antigravityTransitionGrant(name)))
					spec := f.spec(d)
					spec.AntigravityLoginSource = ws.AntigravityStorageKeychain
					return quotaCooldownScopeKeyWithIdentity(spec, "", id.AccountKeyHash, quotaCooldownBucketForSpec(spec))
				}
				if cool != "429" {
					q.Record(scope(cool), QuotaLimitEvent{Runtime: "antigravity", ModelBucket: "gemini",
						AccountEmail: cool + "@example.com", AccountIdentityKnown: true,
						ResetsAt: f.now.Add(time.Hour), ParsedResetTime: true})
				}
				r, n := f.turn(d)
				_, h := q.Active(scope("host"))
				_, file := q.Active(scope("file"))
				staged, _ := os.ReadFile(trace)
				t.Logf("target=%s staged=%q H=%t F=%t", target, staged, h, file)
				blocked := cool == target
				wantH := cool == "host" || cool == "429" && target == "host"
				wantFile := cool == "file" || cool == "429" && target == "file"
				if string(staged) != stage || h != wantH || file != wantFile || r.CooldownBlocked != blocked || blocked && n != 0 || !blocked && n != 1 {
					t.Error("preflight or cooldown attributed to the wrong login")
				}
				if blocked || cool == "429" {
					if r.FailureCode != "rate_limited" || r.AccountEmail != target+"@example.com" {
						t.Error("wrong limit report")
					}
				} else if r.Status != "completed" {
					t.Error("available login did not run")
				}
				f.background(&d)("", stage)
				f.now = f.now.Add(8 * 24 * time.Hour)
				env["NATIVE_AGY_FAKE"] = "turn"
				if r, n := f.turn(d); n != 1 || r.Status != "completed" {
					t.Error("expired limit did not recover")
				}
				rechecks, _ := os.ReadFile(env["TEST_AGY_RECHECK_TRACE"])
				if target == "host" && string(rechecks) != "000" || target == "file" && len(rechecks) != 0 {
					t.Errorf("unexpected auth-only recheck stages %q", rechecks)
				}
			})
		}
	}
	for _, child := range []string{"logout", "logout-with-unified", "switch-with-unified", "opaque-switch"} {
		t.Run(child, func(t *testing.T) {
			f := newLoginChangeFixture(t, fake, false)
			d := f.discover().Diagnostics[0]
			env := f.opts.Environment
			env["NATIVE_AGY_FAKE"] = "midturn-quota-429-after-text"
			if child != "logout" {
				shell := filepath.Join(f.bin, "write-unified")
				writeAntigravityTestFile(t, shell, fmt.Sprintf(`#!/bin/sh
set -e
for arg; do
 if [ "$prev" = --gemini-dir ]; then
  aux="$arg/antigravity-cli/antigravity-oauth-token-unified"
  echo '%s' > "$aux"
  echo fixture > "$aux-session"
 fi
 prev=$arg
done
exec "%s" "$@"
`, antigravityTransitionGrant("file"), fake))
				env["TEST_AGY_STORE_ACP"] = shell
			}
			if r, n := f.turn(d); n != 1 || r.FailureCode != "rate_limited" || r.AccountEmail != "file@example.com" {
				t.Fatal("missing initial file limit")
			}
			aux := filepath.Join(f.home(), "antigravity-oauth-token-unified")
			if child != "logout" {
				env["TEST_AGY_STORE_ACP"] = fake
				for _, name := range []string{aux, aux + "-session"} {
					if _, err := os.Stat(name); err != nil {
						t.Fatal("child did not create its unified login")
					}
				}
			}
			if err := os.Remove(f.file); err != nil {
				t.Fatal(err)
			}
			env["NATIVE_AGY_FAKE"] = "signed-out"
			if child == "switch-with-unified" || child == "opaque-switch" {
				data := antigravityTransitionGrant("next")
				if child == "opaque-switch" {
					data = "opaque-next"
				}
				writeAntigravityTestFile(t, f.file, data)
				env["NATIVE_AGY_FAKE"] = "token-file"
			}
			r, n := f.turn(d)
			if child == "switch-with-unified" || child == "opaque-switch" {
				if r.Status != "completed" || n != 1 {
					t.Error("new account blocked")
				}
			} else if r.CooldownBlocked || r.FailureCode != "authentication_required" || r.AccountEmail != "" || n != 0 {
				t.Error("logged out account remained active")
			}
			for _, p := range []string{aux, aux + "-session"} {
				if _, err := os.Stat(p); !os.IsNotExist(err) {
					t.Error("left the previous grant in the home")
				}
			}
			writeAntigravityTestFile(t, f.file, antigravityTransitionGrant("file"))
			env["NATIVE_AGY_FAKE"] = "token-file"
			if r, n := f.turn(d); !r.CooldownBlocked || n != 0 {
				t.Error("relogin lost the old limit")
			}
		})
	}
	for _, script := range []bool{false, true} {
		t.Run(fmt.Sprintf("replace-script-%t", script), func(t *testing.T) {
			f := newLoginChangeFixture(t, fake, script)
			catalog := f.discover()
			if err := os.Remove(filepath.Join(f.bin, "agy")); err != nil {
				t.Fatal(err)
			}
			installAntigravityLoginCLI(t, f.bin, !script)
			refresh := make(chan struct{}, 1)
			refresh <- struct{}{}
			ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
			defer cancel()
			publishes, settled := 0, 0
			err := MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
				Initial: catalog, Discovery: f.opts, Discover: Discover, Refresh: refresh,
				RefreshInterval: time.Hour, FullRefreshEveryTicks: 4,
				OnChanged:                    func(next DiscoveryResult) error { publishes++; catalog = next; return nil },
				AntigravityRefreshGeneration: func() uint64 { return uint64(settled + 1) },
				OnAntigravityRefreshSettled: func(_ uint64, ready bool) {
					settled++
					if !ready || settled == 2 {
						cancel()
					} else {
						refresh <- struct{}{}
					}
				}})
			d := catalog.Installations["antigravity"]
			t.Logf("settled=%d published=%d wrapper=%t follows=%t", settled, publishes, d.AntigravityFileLogin.Wrapper, d.AntigravityFileLogin.FollowsHost)
			if !errors.Is(err, context.Canceled) || settled != 2 || publishes != 1 || d.AntigravityFileLogin.Wrapper == script {
				t.Error("catalog did not publish exactly one login change")
			}
			if script {
				f.security(1)
			} else {
				f.security(0)
				f.opts.Environment["NATIVE_AGY_FAKE"] = "turn"
			}
			if r, n := f.turn(d); n != 1 || r.Status != "completed" {
				t.Error("replacement unavailable")
			}
			want := "0"
			if script {
				want = "1"
			}
			f.background(&d)("", want)
		})
	}
	t.Run("resident", func(t *testing.T) {
		f := newLoginChangeFixture(t, fake, true)
		env := f.opts.Environment
		env["GEMINI_API_KEY"] = "fixture"
		f.forceFile()
		d := f.discover().Diagnostics[0]
		if !d.AntigravityFileLogin.FollowsHost {
			t.Fatal("missing initial file discovery")
		}
		f.security(0)
		background := f.background(&d)
		first := background("s", "00")
		env["NATIVE_AGY_FAKE"] = "token-file"
		next := f.discover().Diagnostics[0]
		if next.AccountKeyHash != d.AccountKeyHash || next.AntigravityLoginSource != ws.AntigravityStorageFileStore || next.AntigravityFileLogin.FollowsHost {
			t.Fatal("did not verify forced file use")
		}
		d = next
		second := background("s", "1")
		again := background("s", "")
		if first == second || second != again {
			t.Error("resident did not switch exactly once")
		}
	})
}

func (f *loginChangeFixture) background(d *RuntimeDiagnostic) func(string, string) string {
	t := f.t
	env := f.opts.Environment
	invoker := ModelInvoker{
		TempBase: t.TempDir(), StableWorkDir: t.TempDir(), AntigravitySessions: &AntigravitySessions{Root: t.TempDir()},
		Lookup: func(context.Context, string) (ModelInvokeRuntime, bool, error) {
			return ModelInvokeRuntime{
				ExecutablePath: d.ExecutablePath, Environment: env, Version: d.Version,
				AntigravityFileWrapper: d.AntigravityLoginSource.UsesFileWrapper(d.ExecutablePath, d.ExecutableOverride),
				AntigravityFileRetry:   d.AntigravityFileRetry, AntigravityFileLogin: d.AntigravityFileLogin}, true, nil
		}}
	t.Cleanup(func() { invoker.Close() })
	return func(session, want string) string {
		t.Helper()
		env["NATIVE_AGY_FAKE"] = "model-invoke-json"
		trace := env["TEST_AGY_STORE_TRACE"]
		if err := os.Remove(trace); err != nil && !os.IsNotExist(err) {
			t.Fatal(err)
		}
		result := invoker.Invoke(t.Context(), ModelInvokeRequest{
			RuntimeType: "antigravity", Mode: ModelInvokeText, Instructions: "Test", Input: "Test",
			Timeout: 10 * time.Second, SessionKey: session, StreamDeltas: session != ""})
		data, _ := os.ReadFile(trace)
		t.Logf("background resident=%t outcome=%s staged=%q", result.StatefulSession, result.Outcome, data)
		if result.Outcome != ModelInvokeCompleted || result.StatefulSession != (session != "") || string(data) != want {
			t.Errorf("expected stage trace %q", want)
		}
		return result.SessionInstanceID
	}
}

// A file-only wrapper must challenge whenever no grant is staged. Check
// both the ACP and print flag, independently of the simulated response.
func (f *loginChangeFixture) forceFile() {
	writeAntigravityTestFile(f.t, filepath.Join(f.bin, "agy"), fmt.Sprintf(`#!/bin/sh
export AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1
for arg; do
 case "$prev" in
  --gemini-dir|--gemini_dir)
   if [ ! -s "$arg/antigravity-cli/antigravity-oauth-token" ]; then
    export NATIVE_AGY_FAKE=signed-out
   fi ;;
 esac
 prev=$arg
done
exec "%s" "$@"
`, filepath.Join(f.bin, "helper")))
}

func (f *loginChangeFixture) home() string {
	f.t.Helper()
	home, err := ws.RuntimeHomePath(f.executor.RuntimeHomeRoot, ws.RuntimeHomeIdentity{TenantID: "t", OwnerActorID: "o", AgentID: "a", ScopeID: f.t.Name(), ProviderType: "antigravity"})
	if err != nil {
		f.t.Fatal(err)
	}
	return ws.AntigravityAppDataDir(home)
}

func (f *loginChangeFixture) installIndependent(account string) {
	writeAntigravityTestFile(f.t, filepath.Join(f.bin, "agy"), fmt.Sprintf(`#!/bin/sh
for arg; do
 if [ "$prev" = --gemini-dir ]; then
   echo '%s' > "$arg/antigravity-cli/antigravity-oauth-token"
 fi
 prev=$arg
done
exec "%s" "$@"
`, antigravityTransitionGrant(account), filepath.Join(f.bin, "helper")))
}

// Before independent wrapper homes, the daemon staged a unified host
// login before the wrapper wrote its own legacy token in the same Context.
func TestAntigravityIndependentUpgrade(t *testing.T) {
	fake := buildAntigravityFakeBinary(t)
	for _, name := range []string{"reuse", "switch", "different-email", "modified-session", "unmarked", "detached"} {
		t.Run(name, func(t *testing.T) {
			f := newLoginChangeFixture(t, fake, true)
			if err := os.Remove(f.file); err != nil {
				t.Fatal(err)
			}
			old := antigravityTransitionGrant("first")
			if name == "different-email" || name == "detached" {
				old = `{"email":"first@example.com","refresh_token":"fixture"}`
			} else {
				writeAntigravityTestFile(t, f.file+"-unified", antigravityTransitionGrant("host"))
				writeAntigravityTestFile(t, f.file+"-unified-session", "paired")
			}
			h, err := ws.PrepareAntigravityRuntimeHome(t.Context(), f.executor.RuntimeHomeRoot, f.opts.Environment,
				ws.RuntimeHomeIdentity{TenantID: "t", OwnerActorID: "o", AgentID: "a", ScopeID: t.Name(), ProviderType: "antigravity"}, nil)
			if err != nil {
				t.Fatal(err)
			}
			if err := h.Close(); err != nil {
				t.Fatal(err)
			}
			legacy := filepath.Join(f.home(), "antigravity-oauth-token")
			writeAntigravityTestFile(t, legacy, old)
			session := "paired"
			switch name {
			case "modified-session", "detached":
				session = "child"
				writeAntigravityTestFile(t, legacy+"-unified-session", session)
			case "unmarked":
				if err := os.Remove(filepath.Join(f.home(), ".linger-auth-source.sha256.antigravity-oauth-token-unified")); err != nil {
					t.Fatal(err)
				}
			}
			target := "second"
			if name == "reuse" {
				target = "first"
			}
			f.installIndependent(target)
			d := f.discover().Diagnostics[0]
			if !d.AntigravityFileLogin.Independent || d.AccountEmail != target+"@example.com" {
				t.Fatal("independent grant not discovered")
			}
			if name == "unmarked" || name == "modified-session" || name == "detached" {
				before := f.prompts()
				_, err = f.executor.Start(t.Context(), f.spec(d), func(context.Context, protocol.Event) error { return nil })
				if !errors.Is(err, ws.ErrAntigravityLoginUnavailable) || f.prompts() != before {
					t.Fatal("ran with an ambiguous grant")
				}
				beforeFiles := map[string]string{"": old, "-unified-session": session}
				if name != "detached" {
					beforeFiles["-unified"] = antigravityTransitionGrant("host")
				}
				for suffix, want := range beforeFiles {
					if got, err := os.ReadFile(legacy + suffix); err != nil || string(got) != want {
						t.Error("changed an unverified grant")
					}
				}
				return
			}
			for range 2 {
				if r, n := f.turn(d); n != 1 || r.Status != "completed" {
					t.Fatal("could not resume with the confirmed grant")
				}
				if id, ok := ws.ReadAntigravityPublicIdentityInAppDataDir(f.home()); !ok || id.AccountKeyHash != d.AccountKeyHash {
					t.Fatal("wrong independent grant")
				}
				for _, suffix := range []string{"-unified", "-unified-session"} {
					if _, err := os.Stat(legacy + suffix); !os.IsNotExist(err) {
						t.Fatal("obsolete host projection retained")
					}
				}
			}
		})
	}
}

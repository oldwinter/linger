package provider

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	ws "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

func antigravityTransitionGrant(label string) string {
	return fmt.Sprintf(`{"sub":%q,"email":%q,"refresh_token":%q}`, label, label+"@example.com", "fixture-"+label)
}

func TestAntigravityEffectiveLogin(t *testing.T) {
	fake := buildAntigravityFakeBinary(t)
	for _, kind := range []string{"forwarder", "opaque-native", "reverse", "forwarder-return"} {
		reverse := kind == "reverse" || kind == "forwarder-return"
		for _, cool := range []string{"old", "active", "429"} {
			t.Run(kind+"/"+cool, func(t *testing.T) {
				bin := t.TempDir()
				env := map[string]string{"HOME": t.TempDir(), "PATH": bin, "ORCA_CLI_COMMAND": mockAntigravityKeychain(t, bin)}
				agy := filepath.Join(bin, "agy")
				executable, grant := "#!/bin/sh\nexit 1\n", antigravityTransitionGrant("file")
				if kind == "opaque-native" {
					executable, grant = "\xcf\xfa\xed\xfe", "opaque-fixture"
				}
				writeAntigravityTestFile(t, agy, executable)
				writeAntigravityTestFile(t, filepath.Join(ws.AntigravityUserAppDataDir(env), "antigravity-oauth-token"), grant)
				file, ok := ws.ReadAntigravityFileIdentity(env, true)
				if !ok {
					t.Fatal("fixture missing")
				}
				host, ok := ws.ParseAntigravityPublicIdentity([]byte(antigravityTransitionGrant("host")))
				if !ok {
					t.Fatal("fixture missing")
				}
				old, active := host, file
				source := ws.AntigravityStorageKeychain
				var evidence ws.AntigravityFileLogin
				if reverse {
					old, active = file, host
					source = ws.AntigravityStorageFileStore
					if kind == "reverse" {
						writeAntigravityTestFile(t, agy, "\xcf\xfa\xed\xfe")
					} else {
						installAntigravityLoginCLI(t, bin, true)
						env["TEST_AGY_STORE_ACP"], env["TEST_AGY_STORE_TRACE"], env["NATIVE_AGY_FAKE"] = fake, filepath.Join(t.TempDir(), "trace"), "turn"
						writeAntigravityTestFile(t, filepath.Join(bin, "security"), "#!/bin/sh\nexit 44\n")
						d, err := Discover(t.Context(), DiscoveryOptions{Runtimes: []string{"antigravity"}, Environment: env, TempBase: t.TempDir(), Timeout: 8 * time.Second})
						if err != nil || len(d.Diagnostics) != 1 || d.Diagnostics[0].AntigravityLoginSource != source || d.Diagnostics[0].AccountKeyHash != file.AccountKeyHash {
							t.Fatal("missing file discovery")
						}
						evidence = d.Diagnostics[0].AntigravityFileLogin
						writeAntigravityTestFile(t, filepath.Join(bin, "security"), "#!/bin/sh\nexit 0\n")
					}
				} else {
					writeAntigravityTestFile(t, filepath.Join(bin, "security"), "#!/bin/sh\nexit 44\n")
				}
				spec := OperationSpec{Provider: "antigravity", OperationKind: "run.start", TaskID: "turn", Prompt: "test", WorkingDirectory: t.TempDir(), Environment: env, ExecutablePath: agy, Model: "gemini-pro",
					TenantID: "t", OwnerActorID: "o", AgentID: "a", ScopeID: "scope", AccountEmail: old.Email, AccountIdentityKnown: true, AccountKeyHash: old.AccountKeyHash, AntigravityLoginSource: source, AntigravityFileLogin: evidence}
				now := time.Now()
				q := NewQuotaCooldownTracker(func() time.Time { return now })
				scope := func(id ws.AntigravityPublicIdentity) string {
					return quotaCooldownScopeKeyWithIdentity(spec, "fixed", id.AccountKeyHash, quotaCooldownBucketForSpec(spec))
				}
				if cool != "429" {
					id := old
					if cool == "active" {
						id = active
					}
					q.Record(scope(id), QuotaLimitEvent{Runtime: "antigravity", ModelBucket: quotaCooldownBucketForSpec(spec), AccountEmail: id.Email, AccountIdentityKnown: true, ResetsAt: now.Add(time.Hour), ParsedResetTime: true})
				}
				calls, executed := 0, "none"
				x := Executor{RuntimeHomeRoot: t.TempDir(), TempBase: t.TempDir(), QuotaCooldown: q, AntigravityCredentialFingerprint: func(map[string]string) string { return "fixed" },
					NewBackend: func(_ string, _ native.Profile) (native.Runtime, error) {
						return fakeFailoverRuntime{onStart: func(_ context.Context, _ string, run native.RunSpec) (*native.Run, error) {
							calls++
							data, err := os.ReadFile(filepath.Join(ws.AntigravityAppDataDir(run.RuntimeHome), "antigravity-oauth-token"))
							switch {
							case os.IsNotExist(err):
								executed = "H"
							case string(data) == grant:
								executed = "F"
							default:
								executed = "unknown"
							}
							if cool == "429" {
								return finishedRun(native.Outcome{Status: "failed", Error: "Individual quota reached. Resets in 2h."}), nil
							}
							return finishedRun(native.Outcome{Status: "completed", Output: "ok"}), nil
						}}, nil
					}}
				op, err := x.Start(t.Context(), spec, func(context.Context, protocol.Event) error { return nil })
				if err != nil {
					t.Fatal(err)
				}
				r := <-op.Result
				_, h := q.Active(scope(host))
				_, f := q.Active(scope(file))
				wantCalls, wantExecuted, wantH, wantF := 1, "F", cool == "old", cool != "old"
				if reverse {
					wantExecuted, wantH, wantF = "H", wantF, wantH
				}
				if cool == "active" {
					wantCalls, wantExecuted = 0, "none"
				}
				t.Logf("executed=%s preflight=%t calls=%d report=%q known=%t H=%t F=%t", executed, r.CooldownBlocked, calls, r.AccountEmail, r.AccountIdentityKnown, h, f)
				if calls != wantCalls || executed != wantExecuted || r.CooldownBlocked != (cool == "active") || h != wantH || f != wantF {
					t.Error("login and quota disagree")
				}
				if cool == "old" {
					if r.Status != "completed" {
						t.Error("eligible account failed")
					}
				} else if r.FailureCode != "rate_limited" || r.AccountEmail != active.Email || !r.AccountIdentityKnown {
					t.Error("wrong limit attribution")
				}
			})
		}
	}
}

func TestAntigravityLoginProgram(t *testing.T) {
	fake := buildAntigravityFakeBinary(t)
	for _, tc := range []string{"replacement", "opaque", "independent"} {
		t.Run(tc, func(t *testing.T) {
			bin := t.TempDir()
			agy := installAntigravityLoginCLI(t, bin, tc != "opaque")
			trace := filepath.Join(t.TempDir(), "trace")
			env := map[string]string{"HOME": t.TempDir(), "PATH": bin, "ORCA_CLI_COMMAND": mockAntigravityKeychain(t, bin), "TEST_AGY_STORE_ACP": fake, "TEST_AGY_STORE_TRACE": trace, "NATIVE_AGY_FAKE": "token-file"}
			security := func(code string) {
				writeAntigravityTestFile(t, filepath.Join(bin, "security"), "#!/bin/sh\nexit "+code+"\n")
			}
			security("44")
			host := antigravityTransitionGrant("file")
			if tc == "opaque" {
				host = "opaque-login"
			}
			if tc == "independent" {
				writeAntigravityTestFile(t, agy, fmt.Sprintf(`#!/bin/sh
prev=""
for arg; do
 if [ "$prev" = "--gemini-dir" ] || [ "$prev" = "--gemini_dir" ]; then
   if [ "$NATIVE_AGY_FAKE" = model-invoke-json ] && [ -f "$arg/antigravity-cli/antigravity-oauth-token" ]; then exit 4; fi
   echo '%s' > "$arg/antigravity-cli/antigravity-oauth-token"
 fi
 prev=$arg
done
exec "%s" "$@"
`, antigravityTransitionGrant("c"), filepath.Join(bin, "helper")))
			}
			writeAntigravityTestFile(t, filepath.Join(ws.AntigravityUserAppDataDir(env), "antigravity-oauth-token"), host)
			found, err := Discover(t.Context(), DiscoveryOptions{Runtimes: []string{"antigravity"}, Environment: env, TempBase: t.TempDir(), Timeout: 8 * time.Second})
			if err != nil || len(found.Diagnostics) != 1 {
				t.Fatal("missing diagnostic")
			}
			d := found.Diagnostics[0]
			if d.Status != "ready" || d.AntigravityLoginSource != ws.AntigravityStorageFileStore || tc == "independent" && d.AccountEmail != "c@example.com" || tc == "opaque" && d.AccountKeyHash != "" {
				t.Fatalf("unexpected discovery: status=%s source=%s known=%t", d.Status, d.AntigravityLoginSource, d.AccountIdentityKnown)
			}
			spec := OperationSpec{Provider: d.Type, OperationKind: "run.start", TaskID: "turn", Prompt: "test", WorkingDirectory: t.TempDir(), Environment: env, ExecutablePath: agy, Model: "gemini-pro", TenantID: "t", OwnerActorID: "o", AgentID: "a", ScopeID: "scope", AccountEmail: d.AccountEmail, AccountIdentityKnown: d.AccountIdentityKnown, AccountKeyHash: d.AccountKeyHash, AntigravityFileLogin: d.AntigravityFileLogin, AntigravityLoginSource: d.AntigravityLoginSource}
			calls := 0
			x := Executor{RuntimeHomeRoot: t.TempDir(), TempBase: t.TempDir(), QuotaCooldown: NewQuotaCooldownTracker(time.Now), NewBackend: func(_ string, _ native.Profile) (native.Runtime, error) {
				return fakeFailoverRuntime{onStart: func(_ context.Context, _ string, run native.RunSpec) (*native.Run, error) {
					calls++
					p := filepath.Join(ws.AntigravityAppDataDir(run.RuntimeHome), "antigravity-oauth-token")
					if tc == "independent" {
						if calls == 1 {
							if _, e := os.Stat(p); !os.IsNotExist(e) {
								t.Error("injected a host grant into an independent login")
							}
						}
						writeAntigravityTestFile(t, p, antigravityTransitionGrant("c"))
					} else if data, err := os.ReadFile(p); err != nil || string(data) != host {
						t.Error("confirmed grant missing")
					}
					return finishedRun(native.Outcome{Status: "completed", Output: "ok"}), nil
				}}, nil
			}}
			turn := func() bool {
				op, err := x.Start(t.Context(), spec, func(context.Context, protocol.Event) error { return nil })
				if err != nil {
					return false
				}
				return (<-op.Result).Status == "completed"
			}
			if tc == "replacement" {
				if err := os.Remove(agy); err != nil {
					t.Fatal(err)
				}
				installAntigravityLoginCLI(t, bin, false)
			} else if !turn() {
				t.Fatal("initial turn failed")
			}
			security("1")
			want := tc != "replacement"
			if turn() != want || want && calls != 2 || !want && calls != 0 {
				t.Errorf("outage foreground calls=%d", calls)
			}
			env["NATIVE_AGY_FAKE"] = "model-invoke-json"
			for _, resident := range []bool{false, true} {
				if err := os.Remove(trace); err != nil && !os.IsNotExist(err) {
					t.Fatal(err)
				}
				invoker := ModelInvoker{TempBase: t.TempDir(), StableWorkDir: t.TempDir(), AntigravitySessions: &AntigravitySessions{Root: t.TempDir()}, Lookup: func(context.Context, string) (ModelInvokeRuntime, bool, error) {
					return ModelInvokeRuntime{ExecutablePath: agy, Environment: env, AntigravityFileWrapper: d.AntigravityLoginSource.UsesFileWrapper(d.AntigravityFileRetry, agy, ""), AntigravityFileLogin: d.AntigravityFileLogin, AntigravityFileAccount: d.AccountKeyHash}, true, nil
				}}
				req := ModelInvokeRequest{RuntimeType: "antigravity", Mode: ModelInvokeText, Instructions: "Test", Input: "Hello", Timeout: 10 * time.Second}
				if resident {
					req.SessionKey, req.StreamDeltas = "session", true
				}
				result := invoker.Invoke(t.Context(), req)
				invoker.Close()
				got, _ := os.ReadFile(trace)
				if (result.Outcome == ModelInvokeCompleted) != want || want && string(got) != "1" || !want && len(got) != 0 {
					t.Errorf("outage resident=%t outcome=%s staged=%q", resident, result.Outcome, got)
				}
			}
		})
	}
}

func TestAntigravityProbeScheduling(t *testing.T) {
	fake := buildAntigravityFakeBinary(t)
	bin := t.TempDir()
	installAntigravityLoginCLI(t, bin, true)
	env := map[string]string{"HOME": t.TempDir(), "PATH": bin, "ORCA_CLI_COMMAND": mockAntigravityKeychain(t, bin), "TEST_AGY_STORE_ACP": fake, "NATIVE_AGY_FAKE": "token-file", "TEST_AGY_STORE_TRACE": filepath.Join(t.TempDir(), "trace")}
	writeAntigravityTestFile(t, filepath.Join(ws.AntigravityUserAppDataDir(env), "antigravity-oauth-token"), antigravityTransitionGrant("file"))
	opts := DiscoveryOptions{Runtimes: []string{"antigravity"}, Environment: env, TempBase: t.TempDir(), Timeout: 8 * time.Second}
	ready, err := Discover(t.Context(), opts)
	if err != nil || len(ready.Diagnostics) != 1 || ready.Diagnostics[0].Status != "ready" {
		t.Fatal("fixture unavailable")
	}
	b := newRuntimeProbeBackoff()
	security := func(code string) {
		writeAntigravityTestFile(t, filepath.Join(bin, "security"), "#!/bin/sh\nexit "+code+"\n")
	}
	for i := 0; i <= authProbeErrorBackoffThreshold; i++ {
		code := "1"
		if i == authProbeErrorBackoffThreshold {
			code = "0"
		}
		security(code)
		now := time.Now()
		next, probed, _, err := refreshRuntimeAuthenticationScheduled(t.Context(), ready, opts, true, b, map[string]int{}, map[string]time.Time{}, map[string]bool{"antigravity": true}, nil, 0, true, true, time.Minute, now, nil, 1)
		if err != nil || len(probed) != 1 {
			t.Fatal("requested probe skipped")
		}
		updateBackoffForDiagnostics(b, ready, ready, next.Diagnostics, probed, false, now, time.Now(), time.Minute, time.Minute)
		retained := retainReadyRuntimesDuringTransientFailures(ready, ready, next, map[string]int{}, false, nil)
		raw, visible := next.Diagnostics[0], retained.Diagnostics[0]
		failed := code == "1"
		t.Logf("observed=%s degraded=%t retained=%s conclusive=%t", raw.Status, b.isDegraded("antigravity"), visible.Status, antigravityResultConclusive(next))
		if raw.authProbeFailed != failed || antigravityResultConclusive(next) == failed || b.isDegraded("antigravity") != failed || visible.Status != "ready" || visible.AccountKeyHash != ready.Diagnostics[0].AccountKeyHash || visible.authProbeDegraded != failed {
			t.Error("raw and retained login states disagree")
		}
		if i == authProbeErrorBackoffThreshold-1 && !b.shouldSkip("antigravity", time.Now()) {
			t.Fatal("the error threshold did not start backoff")
		}
		ready = retained
	}
}

func TestAntigravityGrantBundle(t *testing.T) {
	const legacy = "antigravity-oauth-token"
	const unified = legacy + "-unified"
	const session = unified + "-session"
	for _, tc := range []struct {
		name   string
		files  []string
		opaque bool
	}{
		{"dual", []string{legacy, unified, session}, false},
		{"unified", []string{unified, session}, false},
		{"opaque", []string{legacy}, true},
	} {
		actions := []string{"switch", "delete"}
		// Only a parseable account difference proves drift. Opaque writes to
		// an unchanged host grant can be legitimate in-home refreshes.
		if !tc.opaque {
			actions = append(actions, "native")
		}
		for _, action := range actions {
			t.Run(tc.name+"/"+action, func(t *testing.T) {
				root := t.TempDir()
				env := map[string]string{"HOME": t.TempDir()}
				host := ws.AntigravityUserAppDataDir(env)
				id := ws.RuntimeHomeIdentity{TenantID: "t", OwnerActorID: "o", AgentID: "a", ScopeID: "scope", ProviderType: "antigravity"}
				prepare := func(adopted string) string {
					t.Helper()
					h, err := ws.PrepareAntigravityRuntimeHomeWithOptions(t.Context(), root, env, id, nil, ws.AntigravityRuntimeHomeOptions{AdoptedAccountKeyHash: adopted})
					if err != nil {
						t.Fatal(err)
					}
					defer h.Close()
					return ws.AntigravityAppDataDir(h.Path)
				}
				write := func(dir, name string) {
					for _, file := range tc.files {
						data := antigravityTransitionGrant(name)
						if file == session || tc.opaque {
							data = name + "-opaque"
						}
						writeAntigravityTestFile(t, filepath.Join(dir, file), data)
					}
				}
				write(host, "a")
				dir := prepare("")
				write(dir, "c")
				c, ok := ws.ReadAntigravityPublicIdentityInAppDataDir(dir)
				if !ok || c.AccountKeyHash == "" {
					t.Fatal("missing isolated grant")
				}
				expected := "c"
				switch action {
				case "switch":
					write(host, "b")
				case "delete":
					for _, name := range tc.files {
						if err := os.Remove(filepath.Join(host, name)); err != nil {
							t.Fatal(err)
						}
					}
				case "native":
					expected = "a"
					c.AccountKeyHash = ""
				}
				prepare(c.AccountKeyHash)
				for _, name := range tc.files {
					data, err := os.ReadFile(filepath.Join(dir, name))
					want := antigravityTransitionGrant(expected)
					if name == session || tc.opaque {
						want = expected + "-opaque"
					}
					if err != nil || string(data) != want {
						t.Errorf("%s lost bundle for %s", name, expected)
					}
				}
			})
		}
	}
}

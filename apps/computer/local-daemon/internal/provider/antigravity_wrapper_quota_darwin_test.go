package provider

import (
	"bytes"
	"context"
	"encoding/json"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	ws "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

func writeAntigravityTestFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o700); err != nil {
		t.Fatal(err)
	}
}

func mockAntigravityKeychain(t *testing.T, bin string) string {
	t.Helper()
	// Keep both metadata probes inside the test. security uses the process PATH.
	writeAntigravityTestFile(t, filepath.Join(bin, "security"), "#!/bin/sh\nexit 0\n")
	orca := filepath.Join(bin, "orca")
	writeAntigravityTestFile(t, orca, `#!/bin/sh
echo '{"ok":true,"result":{"activeAccountId":"host","accounts":[{"id":"host","email":"host@example.com","subject":"host"}],"currentAccount":{"email":"host@example.com","subject":"host","identityKnown":true}}}'
`)
	t.Setenv("PATH", bin)
	ws.InvalidateAntigravityOrcaIdentityCache()
	t.Cleanup(ws.InvalidateAntigravityOrcaIdentityCache)
	return orca
}

func TestAntigravityFileWrapperWithHostKeychain(t *testing.T) {
	home := t.TempDir()
	bin := filepath.Join(home, "bin")
	orca := mockAntigravityKeychain(t, bin)
	helper, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	agy := filepath.Join(bin, "agy")
	const wrapper = `#!/bin/sh
export AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1
for arg in "$@"; do
    if [ "$prev" = "--gemini-dir" ] && [ ! -f "$arg/antigravity-cli/$TEST_LOGIN_FILE" ]; then
        export LINGER_TEST_AGY_PROTOCOL_MODE=auth-required
    fi
    prev=$arg
done
exec "$TEST_AGY_HELPER" "$@"
`
	outside := filepath.Join(home, "custom", "agy")
	writeAntigravityTestFile(t, agy, wrapper)
	writeAntigravityTestFile(t, outside, wrapper)
	env := map[string]string{"HOME": home, "PATH": bin, "ORCA_CLI_COMMAND": orca, "TEST_AGY_HELPER": helper, testAgyProtocolHelperEnv: filepath.Join(home, "probe.json")}
	const fileEmail = "file@example.com"
	const token = "antigravity-oauth-token"
	const unified = "antigravity-oauth-token-unified"
	env["TEST_LOGIN_FILE"] = token
	writeAntigravityTestFile(t, filepath.Join(ws.AntigravityUserAppDataDir(env), token), testAntigravityOAuthPayload(t, fileEmail, "test", "file"))
	host, state, active := ws.ReadAntigravityHostActivePublicIdentityState(env)
	if !active || state != ws.AntigravityIdentityKnown || host.Email != "host@example.com" {
		t.Fatal("fake Keychain not active")
	}
	file, ok := ws.ReadAntigravityLocalPublicIdentity(env)
	if !ok || file.Email != fileEmail {
		t.Fatal("missing file identity")
	}

	t.Run("native-keychain", func(t *testing.T) {
		// A native probe must never be able to fall back to the stale file login.
		for _, name := range []string{"antigravity-oauth-token-unified", "antigravity-oauth-token-unified-session", "settings.json"} {
			writeAntigravityTestFile(t, filepath.Join(ws.AntigravityUserAppDataDir(env), name), "{}")
		}
		probe, err := native.ProbeAntigravity(t.Context(), native.NewInvocation(helper, nil).WithEnvironment(env), t.TempDir())
		if err != nil || probe.AccountKeyHash != host.AccountKeyHash {
			t.Fatalf("wrong Keychain probe identity: %v", err)
		}
		data, err := os.ReadFile(env[testAgyProtocolHelperEnv])
		var meta struct{ AppDataEntries []string }
		if err != nil || json.Unmarshal(data, &meta) != nil || !slices.Contains(meta.AppDataEntries, "settings.json") {
			t.Fatal("missing native probe settings")
		}
		for _, name := range []string{token, "antigravity-oauth-token-unified", "antigravity-oauth-token-unified-session"} {
			if slices.Contains(meta.AppDataEntries, name) {
				t.Errorf("native probe received %s", name)
			}
		}
	})

	t.Run("standalone-model-probe", func(t *testing.T) {
		probe, err := native.ProbeAntigravity(t.Context(), native.NewInvocation(agy, nil).WithEnvironment(env), t.TempDir())
		if err != nil || probe.AuthenticationRequired || probe.AccountKeyHash != file.AccountKeyHash {
			t.Fatalf("standalone probe lost the file login: %v", err)
		}
	})
	for _, tc := range []struct{ name, configured, source, login string }{
		{"path", "", "", token},
		{"configured-path", agy, "config", token},
		{"environment", agy, "env", token},
		{"outside-path", outside, "config", token},
		{"path-unified", "", "", unified},
		{"opaque-unified", "", "", unified},
		{"opaque-legacy", "", "", token},
		{"no-orca", "", "", token},
	} {
		t.Run(tc.name, func(t *testing.T) {
			env := maps.Clone(env)
			expectEmail := fileEmail
			if tc.name == "no-orca" {
				env["ORCA_CLI_COMMAND"] = filepath.Join(bin, "missing-orca")
				ws.InvalidateAntigravityOrcaIdentityCache()
				t.Cleanup(ws.InvalidateAntigravityOrcaIdentityCache)
			}
			if tc.name == "opaque-legacy" {
				env["HOME"] = t.TempDir()
				expectEmail = ""
				writeAntigravityTestFile(t, filepath.Join(ws.AntigravityUserAppDataDir(env), token), "opaque-legacy-login")
			}
			if tc.login == unified {
				env["HOME"] = t.TempDir()
				env["TEST_LOGIN_FILE"] = unified
				dir := ws.AntigravityUserAppDataDir(env)
				payload := testAntigravityOAuthPayload(t, fileEmail, "test", "file")
				if tc.name == "opaque-unified" {
					payload, expectEmail = "opaque-unified-login", ""
				}
				writeAntigravityTestFile(t, filepath.Join(dir, unified), payload)
				writeAntigravityTestFile(t, filepath.Join(dir, unified+"-session"), "")
			}
			result, err := Discover(t.Context(), DiscoveryOptions{
				Runtimes: []string{"antigravity"}, ConfiguredPaths: map[string]string{"antigravity": tc.configured},
				ConfiguredPathSources: map[string]string{"antigravity": tc.source}, Environment: env, TempBase: t.TempDir(), Timeout: 5 * time.Second,
			})
			if err != nil || len(result.Diagnostics) != 1 || result.Diagnostics[0].Status != "ready" {
				t.Fatalf("wrapper discovery failed: %v", err)
			}
			diag := result.Diagnostics[0]
			if !diag.AccountIdentityKnown || diag.AccountKeyHash == "" || diag.AccountKeyHash == host.AccountKeyHash ||
				(expectEmail != "" && diag.AccountKeyHash != file.AccountKeyHash) || diag.AccountEmail != expectEmail || diag.AntigravityLoginSource != ws.AntigravityStorageFileStore {
				t.Fatal("discovery reported the wrong wrapper account")
			}
			spec := OperationSpec{
				Provider: "antigravity", OperationKind: "run.start", Model: "gemini-pro", Environment: env,
				ExecutablePath: diag.ExecutablePath, ExecutableOverride: diag.ExecutableOverride, ExecutableOverrideSource: diag.ExecutableOverrideSource,
				AntigravityLoginSource: diag.AntigravityLoginSource,
				AccountIdentityKnown:   diag.AccountIdentityKnown, AccountKeyHash: diag.AccountKeyHash, AccountEmail: diag.AccountEmail,
				TenantID: "tenant", OwnerActorID: "owner", AgentID: "agent", ScopeID: "scope", TaskID: "task", WorkingDirectory: t.TempDir(),
			}
			calls := 0
			executor := Executor{
				RuntimeHomeRoot: t.TempDir(), QuotaCooldown: NewQuotaCooldownTracker(time.Now),
				AntigravityCredentialFingerprint: func(map[string]string) string { return "probe" },
				NewBackend: func(_ string, _ native.Profile) (native.Runtime, error) {
					return fakeFailoverRuntime{onStart: func(_ context.Context, prompt string, run native.RunSpec) (*native.Run, error) {
						calls++
						_, err := os.Stat(filepath.Join(ws.AntigravityAppDataDir(run.RuntimeHome), tc.login))
						if prompt == "native-limit" && os.IsNotExist(err) {
							return finishedRun(native.Outcome{Status: "failed", Error: "Individual quota reached. Resets in 1h."}), nil
						}
						if prompt == "native" {
							if os.IsNotExist(err) {
								return finishedRun(native.Outcome{Status: "completed", Output: "ok"}), nil
							}
							return finishedRun(native.Outcome{Status: "failed", FailureCode: "authentication_required"}), nil
						}
						if os.IsNotExist(err) {
							return finishedRun(native.Outcome{Status: "failed", Error: "Authentication required", FailureCode: "authentication_required"}), nil
						}
						if err != nil {
							return nil, err
						}
						if prompt == "exhausted" {
							return finishedRun(native.Outcome{Status: "failed", Error: "Individual quota reached. Resets in 49h."}), nil
						}
						return finishedRun(native.Outcome{Status: "completed", Output: "ok"}), nil
					}}, nil
				},
			}
			start := func(prompt string) Result {
				t.Helper()
				spec.Prompt = prompt
				execution, err := executor.Start(t.Context(), spec, func(context.Context, protocol.Event) error { return nil })
				if err != nil {
					t.Fatal(err)
				}
				return <-execution.Result
			}
			if res := start("available"); res.Status != "completed" {
				t.Fatalf("ready wrapper lost its login: %s", res.FailureCode)
			}
			if res := start("exhausted"); res.FailureCode != "rate_limited" || res.AccountEmail != expectEmail || res.CooldownBlocked {
				t.Fatal("wrong file limit attribution")
			}
			if res := start("retry"); !res.CooldownBlocked || calls != 2 || res.AccountEmail != expectEmail {
				t.Fatal("file cooldown was not enforced")
			}
			if _, _, blocked := activeQuotaCooldownForSpecWithIdentity(executor.QuotaCooldown, spec, "probe", host.AccountKeyHash); blocked {
				t.Fatal("wrapper quota blocked the Keychain account")
			}
			if tc.name == "path" || tc.name == "no-orca" {
				// Replace the script at the same path while discovery is still stale.
				// Neither a wrapper cooldown nor its login can follow the native binary.
				writeAntigravityTestFile(t, agy, "\xcf\xfa\xed\xfe")
				t.Cleanup(func() { writeAntigravityTestFile(t, agy, wrapper) })
				if res := start("native"); res.Status != "completed" || calls != 3 {
					t.Errorf("switched native launch with old discovery: code=%s, blocked=%t", res.FailureCode, res.CooldownBlocked)
				}
				if tc.name == "no-orca" {
					if res := start("native-limit"); res.FailureCode != "rate_limited" || res.AccountEmail != "" || !res.AccountIdentityKnown || res.CooldownBlocked {
						t.Fatal("native Keychain failure inherited the file account")
					}
					if res := start("native"); !res.CooldownBlocked || res.AccountEmail != "" || calls != 4 {
						t.Fatal("unknown native login failed to enforce its own cooldown")
					}
					if _, _, blocked := activeQuotaCooldownForSpecWithIdentity(executor.QuotaCooldown, spec, "probe", file.AccountKeyHash); !blocked {
						t.Fatal("unknown native login erased the file cooldown")
					}
					return
				}
				spec.AccountKeyHash, spec.AccountEmail = host.AccountKeyHash, host.Email
				if res := start("native"); res.Status != "completed" {
					t.Errorf("switched native launch with new discovery: code=%s", res.FailureCode)
				}
				if _, _, blocked := activeQuotaCooldownForSpecWithIdentity(executor.QuotaCooldown, spec, "probe", file.AccountKeyHash); !blocked {
					t.Fatal("native launch erased the wrapper cooldown")
				}
			}
		})
	}
}

func TestAntigravityBackgroundLoginProjection(t *testing.T) {
	fake := buildAntigravityFakeBinary(t)
	bin := t.TempDir()
	env := map[string]string{"HOME": t.TempDir(), "PATH": bin, "ORCA_CLI_COMMAND": mockAntigravityKeychain(t, bin),
		"TEST_PRINT": fake, "GEMINI_API_KEY": "fixture", "NATIVE_AGY_FAKE": "model-invoke-json"}
	dir := ws.AntigravityUserAppDataDir(env)
	for _, suffix := range []string{"", "-unified", "-unified-session"} {
		writeAntigravityTestFile(t, filepath.Join(dir, "antigravity-oauth-token"+suffix), "synthetic-grant")
	}
	agy := filepath.Join(bin, "agy")
	writeAntigravityTestFile(t, agy, `#!/bin/sh
for arg in "$@"; do
    if [ "$prev" = "--gemini_dir" ]; then dir="$arg/antigravity-cli"; fi
    prev=$arg
done
count=0
for file in "$dir"/antigravity-oauth-token*; do
    if [ -f "$file" ]; then count=$((count+1)); fi
done
echo "$count" >> "$TEST_COUNTS"
exec "$TEST_PRINT" "$@"
`)
	for _, resident := range []bool{false, true} {
		var fileWrapper bool
		invoker := ModelInvoker{TempBase: t.TempDir(), StableWorkDir: t.TempDir(),
			AntigravitySessions: &AntigravitySessions{Root: t.TempDir()},
			Lookup: func(context.Context, string) (ModelInvokeRuntime, bool, error) {
				return ModelInvokeRuntime{ExecutablePath: agy, Environment: env, AntigravityFileWrapper: fileWrapper}, true, nil
			},
		}
		t.Cleanup(invoker.Close)
		req := ModelInvokeRequest{RuntimeType: "antigravity", Mode: ModelInvokeText, Instructions: "Test", Input: "Hello", Timeout: 10 * time.Second}
		if resident {
			req.SessionKey, req.StreamDeltas = "background", true
		}
		for _, tc := range []struct {
			mode, want string
			file       bool
		}{
			{"model-invoke-json", "0\n", false}, {"model-invoke-json", "3\n", true},
			{"signed-out", "0\n0\n", false}, {"signed-out", "3\n0\n", true},
		} {
			fileWrapper = tc.file
			env["TEST_COUNTS"] = filepath.Join(t.TempDir(), "counts")
			env["NATIVE_AGY_FAKE"] = tc.mode
			if resident {
				req.SessionKey = tc.mode
			}
			result := invoker.Invoke(t.Context(), req)
			got, err := os.ReadFile(env["TEST_COUNTS"])
			if err != nil || result.Outcome != ModelInvokeCompleted || string(got) != tc.want {
				t.Errorf("resident=%t mode=%s: outcome=%s projected file counts %q, want %q", resident, tc.mode, result.Outcome, got, tc.want)
			}
		}
	}
}

func TestAntigravityPathWrapperRelogin(t *testing.T) {
	fake := buildAntigravityFakeBinary(t)
	const legacy = "antigravity-oauth-token"
	const unified = "antigravity-oauth-token-unified"
	for _, tc := range []struct {
		name, login string
		configured  bool
	}{
		{"path", legacy, false},
		{"configured-same-path", legacy, true},
		{"path-unified", unified, false},
		{"same-keychain-account", legacy, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			bin, work := t.TempDir(), t.TempDir()
			agy := filepath.Join(bin, "agy")
			env := map[string]string{"HOME": t.TempDir(), "PATH": bin, "ORCA_CLI_COMMAND": mockAntigravityKeychain(t, bin), "TEST_ACP": fake, "TEST_LOGIN_FILE": tc.login}
			source := filepath.Join(ws.AntigravityUserAppDataDir(env), tc.login)
			env["TEST_CURRENT_GRANT"] = source
			if tc.login == unified {
				writeAntigravityTestFile(t, source+"-session", "")
			}
			// Only the current synthetic grant can authenticate. The helper's
			// token-file mode supports the legacy file, so check unified here too.
			writeAntigravityTestFile(t, agy, `#!/bin/sh
if [ "$1" = --version ]; then echo 'agy 1.6.4'; exit 0; fi
export AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 NATIVE_AGY_FAKE=signed-out
for arg in "$@"; do
    if [ "$prev" = --gemini-dir ] && /usr/bin/cmp -s "$TEST_CURRENT_GRANT" "$arg/antigravity-cli/$TEST_LOGIN_FILE"; then
        export NATIVE_AGY_FAKE=turn
        if [ "$TEST_LOGIN_FILE" = antigravity-oauth-token ]; then export NATIVE_AGY_FAKE=token-file; fi
    fi
    prev=$arg
done
exec "$TEST_ACP" "$@"
`)
			canonical, err := filepath.EvalSymlinks(agy)
			if err != nil {
				t.Fatal(err)
			}
			if _, state, kc := ws.ReadAntigravityHostActivePublicIdentityState(env); !kc || state != ws.AntigravityIdentityKnown {
				t.Fatal("missing fake Keychain")
			}
			opts := DiscoveryOptions{Runtimes: []string{"antigravity"}, Environment: env, TempBase: t.TempDir(), Timeout: 7 * time.Second}
			if tc.configured {
				opts.ConfiguredPaths = map[string]string{"antigravity": agy}
				opts.ConfiguredPathSources = map[string]string{"antigravity": "config"}
			}
			executor := Executor{RuntimeHomeRoot: t.TempDir(), TempBase: t.TempDir(), QuotaCooldown: NewQuotaCooldownTracker(time.Now)}
			spec := OperationSpec{Provider: "antigravity", OperationKind: "run.start", Model: "gemini-pro", Prompt: "test", Environment: env,
				TenantID: "tenant", OwnerActorID: "owner", AgentID: "agent", ScopeID: "relogin-" + tc.name, TaskID: "task", WorkingDirectory: work}
			t.Cleanup(func() { _, _ = native.StopParkedResidentsForContext(spec.ScopeID) })
			home, err := ws.RuntimeHomePath(executor.RuntimeHomeRoot, ws.RuntimeHomeIdentity{
				TenantID: spec.TenantID, OwnerActorID: spec.OwnerActorID, AgentID: spec.AgentID, ScopeID: spec.ScopeID, ProviderType: spec.Provider,
			})
			if err != nil {
				t.Fatal(err)
			}
			email := "file@example.com"
			if tc.name == "same-keychain-account" {
				email = "host@example.com"
			}
			for _, stage := range []string{"initial", "relogin", "fresh-tracker"} {
				if stage == "fresh-tracker" {
					executor.QuotaCooldown = NewQuotaCooldownTracker(time.Now)
				}
				grant := testAntigravityOAuthPayload(t, email, "test", stage)
				if tc.name == "same-keychain-account" {
					grant = `{"email":"host@example.com","sub":"host","refresh_token":"` + stage + `"}`
				}
				writeAntigravityTestFile(t, source, grant)
				discovery, err := Discover(t.Context(), opts)
				if err != nil || len(discovery.Diagnostics) != 1 {
					t.Fatalf("%s discovery: %v", stage, err)
				}
				d := discovery.Diagnostics[0]
				if d.Status != "ready" || !d.AccountIdentityKnown || d.AccountEmail != email || d.AntigravityLoginSource != ws.AntigravityStorageFileStore || d.ExecutablePath != canonical || d.ExecutableOverride != "" {
					t.Fatalf("%s: unexpected wrapper diagnostic %s", stage, d.Status)
				}
				spec.ExecutablePath = d.ExecutablePath
				spec.AntigravityLoginSource = d.AntigravityLoginSource
				if stage == "fresh-tracker" {
					// Also exercise callers with only the public account fields.
					spec.AntigravityLoginSource = ""
				}
				spec.AccountKeyHash, spec.AccountEmail, spec.AccountIdentityKnown = d.AccountKeyHash, d.AccountEmail, d.AccountIdentityKnown
				op, err := executor.Start(t.Context(), spec, func(context.Context, protocol.Event) error { return nil })
				if err != nil {
					t.Fatal(err)
				}
				result := <-op.Result
				isolated, err := os.ReadFile(filepath.Join(ws.AntigravityAppDataDir(home), tc.login))
				if result.Status != "completed" || err != nil || !bytes.Equal(isolated, []byte(grant)) {
					t.Errorf("%s: stale isolated login, status=%s code=%s", stage, result.Status, result.FailureCode)
				}
			}
		})
	}
}

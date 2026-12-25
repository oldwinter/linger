package provider

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	ws "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

// Give the same fake ACP server a native entry point and a forwarding script.
// Record only the number of files staged for each empty-session probe.
func init() {
	fake := os.Getenv("TEST_AGY_STORE_ACP")
	if fake == "" || len(os.Args) < 2 {
		return
	}
	if os.Args[1] == "--version" {
		fmt.Println("agy 1.6.4")
		os.Exit(0)
	}
	for i, arg := range os.Args {
		if (arg == "--gemini-dir" || arg == "--gemini_dir") && i+1 < len(os.Args) {
			p := filepath.Join(os.Args[i+1], "antigravity-cli", "antigravity-oauth-token")
			count := 0
			for _, suffix := range []string{"", "-unified", "-unified-session"} {
				if _, err := os.Stat(p + suffix); err == nil {
					count++
				}
			}
			trace := os.Getenv("TEST_AGY_STORE_TRACE")
			// Count fresh auth-only probes separately from actual ACP/print launches.
			cwd, _ := os.Getwd()
			if rechecks := os.Getenv("TEST_AGY_RECHECK_TRACE"); rechecks != "" && filepath.Base(cwd) == "workspace" {
				trace = rechecks
			}
			f, err := os.OpenFile(trace, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0600)
			if err != nil {
				os.Exit(2)
			}
			_, writeErr := fmt.Fprint(f, count)
			if closeErr := f.Close(); writeErr != nil || closeErr != nil {
				os.Exit(2)
			}
		}
	}
	if syscall.Exec(fake, append([]string{fake}, os.Args[1:]...), os.Environ()) != nil {
		os.Exit(3)
	}
}

func installAntigravityLoginCLI(t *testing.T, bin string, script bool) string {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	entry := filepath.Join(bin, "agy")
	tool := entry
	if script {
		tool = filepath.Join(bin, "helper")
		writeAntigravityTestFile(t, entry, "#!/bin/sh\nexec \""+tool+"\" \"$@\"\n")
	}
	if err := os.Link(exe, tool); err != nil {
		t.Fatal(err)
	}
	return entry
}

func TestAntigravityLoginEvidence(t *testing.T) {
	fake := buildAntigravityFakeBinary(t)
	for _, tc := range []struct {
		name, mode  string
		script, key bool
	}{
		{"native-file", "token-file", false, false}, {"native-file-key", "token-file", false, true},
		{"wrapper", "token-file", true, false}, {"wrapper-key", "token-file", true, true},
		{"native-keychain", "turn", false, true}, {"forwarder", "turn", true, true},
		{"expired-forwarder-no-file", "signed-out", true, true},
		{"keychain-without-public-account", "turn", true, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			bin := t.TempDir()
			installAntigravityLoginCLI(t, bin, tc.script)
			env := map[string]string{"HOME": t.TempDir(), "PATH": bin, "ORCA_CLI_COMMAND": mockAntigravityKeychain(t, bin), "TEST_AGY_STORE_ACP": fake, "NATIVE_AGY_FAKE": tc.mode}
			if tc.key {
				env["GEMINI_API_KEY"] = "fixture"
			}
			dir := ws.AntigravityUserAppDataDir(env)
			put := func() {
				for _, s := range []string{"", "-unified", "-unified-session"} {
					writeAntigravityTestFile(t, filepath.Join(dir, "antigravity-oauth-token"+s), testAntigravityOAuthPayload(t, "file@example.com", "access", "refresh"))
				}
			}
			opts := DiscoveryOptions{Runtimes: []string{"antigravity"}, Environment: env, TempBase: t.TempDir(), Timeout: 8 * time.Second}
			observe := func(code string, prev *DiscoveryResult, files string, auth int) DiscoveryResult {
				t.Helper()
				script := "#!/bin/sh\nexit " + code + "\n"
				if tc.name == "keychain-without-public-account" {
					marker := filepath.Join(bin, "checked")
					script = fmt.Sprintf("#!/bin/sh\nif [ -f %q ]; then exit 44; fi\n: > %q\n", marker, marker)
				}
				writeAntigravityTestFile(t, filepath.Join(bin, "security"), script)
				env["TEST_AGY_STORE_TRACE"] = filepath.Join(t.TempDir(), "files")
				env["AGY_FAKE_RECORD"] = filepath.Join(t.TempDir(), "requests")
				var res DiscoveryResult
				var err error
				if prev == nil {
					files = "0" + files // The protocol handshake precedes authentication.
					res, err = Discover(t.Context(), opts)
				} else {
					res, err = RefreshRuntimeAuthentication(t.Context(), *prev, opts)
				}
				if err != nil || len(res.Diagnostics) != 1 {
					t.Fatalf("discovery failed: %v", err)
				}
				trace, _ := os.ReadFile(env["TEST_AGY_STORE_TRACE"])
				frames, _ := os.ReadFile(env["AGY_FAKE_RECORD"])
				if string(trace) != files || bytes.Count(frames, []byte("authenticate")) != auth || bytes.Contains(frames, []byte("session/prompt")) {
					t.Errorf("files=%q auth=%d, want %q/%d", trace, bytes.Count(frames, []byte("authenticate")), files, auth)
				}
				return res
			}
			if tc.mode == "signed-out" {
				d := observe("0", nil, "0", 1).Diagnostics[0]
				if d.Status != "ready" || d.AntigravityLoginSource != ws.AntigravityStorageAPIKey || d.AntigravityFileRetry {
					t.Errorf("invented a file retry for %q", d.AntigravityLoginSource)
				}
				put()
				p := pinOperationIdentityStart(Executor{}, OperationSpec{Provider: d.Type, Environment: env, ExecutablePath: d.ExecutablePath, AntigravityLoginSource: d.AntigravityLoginSource, AntigravityFileRetry: d.AntigravityFileRetry})
				if p.fileWrapper {
					t.Error("forwarder selected a later host file")
				}
				return
			}
			put()
			if tc.name == "keychain-without-public-account" {
				writeAntigravityTestFile(t, env["ORCA_CLI_COMMAND"], `#!/bin/sh
echo '{"ok":true,"result":{"accounts":[]}}'
`)
				d := observe("0", nil, "0", 0).Diagnostics[0]
				if d.Status != "ready" || d.AntigravityLoginSource != ws.AntigravityStorageKeychain || d.AccountEmail != "" || d.AccountKeyHash != "" {
					t.Error("borrowed a different store after the probe")
				}
				return
			}
			cold := observe("1", nil, "0", 0).Diagnostics[0]
			if !cold.AccountIdentityInconclusive || cold.AccountIdentityKnown || cold.AntigravityLoginSource != "" || cold.Status == "authentication_required" || (tc.mode == "turn") != (cold.Status == "ready") {
				t.Errorf("cold lookup became %q/%q, inconclusive=%v", cold.Status, cold.AntigravityLoginSource, cold.AccountIdentityInconclusive)
			}
			code, files := "0", "0"
			if tc.mode == "token-file" {
				code, files = "44", "3"
				if tc.script {
					code, files = "0", "03"
				}
			}
			ready := observe(code, nil, files, 0)
			first := ready.Diagnostics[0]
			if first.Status != "ready" || first.AccountKeyHash == "" {
				t.Fatal("missing initial evidence")
			}
			uncertain := observe("1", &ready, "0", 0)
			kept := uncertain.Diagnostics[0]
			if kept.Status != "ready" || !kept.AccountIdentityInconclusive || kept.AccountKeyHash != first.AccountKeyHash || kept.AntigravityLoginSource != first.AntigravityLoginSource {
				t.Errorf("lost previous login: %q/%q", kept.Status, kept.AntigravityLoginSource)
			}
			final := observe(code, &uncertain, files, 0).Diagnostics[0]
			if final.Status != "ready" || final.AccountObservationCached || final.AccountIdentityInconclusive || final.AccountKeyHash != first.AccountKeyHash || final.AntigravityLoginSource != first.AntigravityLoginSource {
				t.Error("did not recover")
			}
			if tc.mode == "token-file" && !tc.key {
				for _, suffix := range []string{"", "-unified", "-unified-session"} {
					if err := os.Remove(filepath.Join(dir, "antigravity-oauth-token"+suffix)); err != nil {
						t.Fatal(err)
					}
				}
				signedOut := observe("44", &ready, "0", 0).Diagnostics[0]
				if signedOut.Status != "authentication_required" || signedOut.AccountIdentityInconclusive || signedOut.AntigravityLoginSource != "" {
					t.Fatal("definitive sign-out ignored")
				}
			}
		})
	}
}

func TestAntigravityProjectedQuota(t *testing.T) {
	for _, tc := range []struct {
		name                     string
		script, independent, key bool
	}{
		{"native-outage", false, false, false}, {"native-outage-key", false, false, true},
		{"native-first", false, false, true}, {"script-first", true, false, false}, {"untrusted-first", true, false, true},
		{"script-switch-unknown", true, true, true}, {"wrapper-outage", true, true, false},
		{"unverified-home", true, true, true},
		{"wrapper-outage-key", true, true, true}, {"host-switch", true, false, false},
		{"host-switch-key", true, false, true}, {"b-only", true, false, false}, {"keychain-switch", true, true, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			bin := t.TempDir()
			env := map[string]string{"HOME": t.TempDir(), "PATH": bin, "ORCA_CLI_COMMAND": mockAntigravityKeychain(t, bin)}
			if tc.key {
				env["GEMINI_API_KEY"] = "fixture"
			}
			agy := filepath.Join(bin, "agy")
			status := "0"
			if tc.script {
				writeAntigravityTestFile(t, agy, "#!/bin/sh\nexit 1\n")
			} else {
				writeAntigravityTestFile(t, agy, "\xcf\xfa\xed\xfe")
				status = "44"
			}
			security := func(code string) {
				writeAntigravityTestFile(t, filepath.Join(bin, "security"), "#!/bin/sh\nexit "+code+"\n")
			}
			security(status)
			const file = "antigravity-oauth-token"
			grant := func(name string) string {
				return testAntigravityOAuthPayload(t, name+"@example.com", name, "grant-"+name)
			}
			project := func(dir, name string) {
				for _, suffix := range []string{"", "-unified", "-unified-session"} {
					writeAntigravityTestFile(t, filepath.Join(dir, file+suffix), grant(name))
				}
			}
			src := ws.AntigravityUserAppDataDir(env)
			project(src, "a")
			aid, ok := ws.ReadAntigravityLocalPublicIdentity(env)
			if !ok {
				t.Fatal("missing host")
			}
			spec := OperationSpec{Provider: "antigravity", OperationKind: "run.start", Environment: env, WorkingDirectory: t.TempDir(), Model: "gemini-pro", TenantID: "t", OwnerActorID: "o", AgentID: "a", ScopeID: "scope", ExecutablePath: agy, AntigravityLoginSource: ws.AntigravityStorageFileStore, AccountEmail: aid.Email, AccountKeyHash: aid.AccountKeyHash, AccountIdentityKnown: true}
			q := NewQuotaCooldownTracker(time.Now)
			fp := "host-1"
			var home string
			calls := 0
			x := Executor{RuntimeHomeRoot: t.TempDir(), TempBase: t.TempDir(), QuotaCooldown: q, AntigravityCredentialFingerprint: func(map[string]string) string { return fp }, NewBackend: func(_ string, p native.Profile) (native.Runtime, error) {
				return fakeFailoverRuntime{onStart: func(_ context.Context, prompt string, run native.RunSpec) (*native.Run, error) {
					if p.AntigravityFileWrapper != tc.script {
						t.Error("changed launch mode")
					}
					if run.AntigravityQuotaBlocked != nil && run.AntigravityQuotaBlocked(false) {
						return finishedRun(native.Outcome{Status: "failed", FailureCode: "rate_limited"}), nil
					}
					home = ws.AntigravityAppDataDir(run.RuntimeHome)
					if calls == 0 && tc.independent {
						project(home, "c")
					}
					calls++
					if prompt == "limit" {
						return finishedRun(native.Outcome{Status: "failed", Error: "Individual quota reached. Resets in 2h."}), nil
					}
					return finishedRun(native.Outcome{Status: "completed", Output: "ok"}), nil
				}}, nil
			}}
			run := func(prompt string) Result {
				t.Helper()
				spec.TaskID, spec.Prompt = prompt, prompt
				op, err := x.Start(t.Context(), spec, func(context.Context, protocol.Event) error { return nil })
				if err != nil {
					t.Fatal(err)
				}
				return <-op.Result
			}
			verify := func(name string) {
				t.Helper()
				for _, s := range []string{"", "-unified", "-unified-session"} {
					data, err := os.ReadFile(filepath.Join(home, file+s))
					if err != nil || string(data) != grant(name) {
						t.Errorf("grant %q changed or lost", s)
					}
				}
			}
			switch tc.name {
			case "native-first", "script-first", "untrusted-first":
				security("1")
				if tc.name == "untrusted-first" {
					spec.AntigravityLoginSource = ws.AntigravityStorageKeychain
					op, err := x.Start(t.Context(), spec, func(context.Context, protocol.Event) error { return nil })
					if op != nil {
						<-op.Result
					}
					if err == nil || op != nil || calls != 0 {
						t.Error("started on unverified store")
					}
					return
				}
				if r := run("limit"); r.CooldownBlocked || r.FailureCode != "rate_limited" || r.AccountEmail != aid.Email || calls != 1 {
					t.Errorf("first confirmed file login: code=%q calls=%d correct account=%t", r.FailureCode, calls, r.AccountEmail == aid.Email)
				}
				verify("a")
			case "b-only":
				project(src, "b")
				bid, ok := ws.ReadAntigravityLocalPublicIdentity(env)
				if !ok {
					t.Fatal("missing second host")
				}
				spec.AccountEmail, spec.AccountKeyHash = bid.Email, bid.AccountKeyHash
				if r := run("limit"); r.CooldownBlocked || r.AccountEmail != bid.Email {
					t.Fatal("B limit missing")
				}
				spec.AccountEmail, spec.AccountKeyHash = aid.Email, aid.AccountKeyHash
				if r := run("retry"); !r.CooldownBlocked || r.AccountEmail != bid.Email || calls != 1 {
					t.Errorf("B limit bypassed by stale discovery: calls=%d", calls)
				}
			case "host-switch", "host-switch-key":
				if r := run("limit"); r.CooldownBlocked || r.AccountEmail != aid.Email {
					t.Fatal("A limit missing")
				}
				project(src, "b")
				if r := run("limit"); r.CooldownBlocked || r.AccountEmail != "b@example.com" || calls != 2 {
					t.Errorf("A blocked B or misattributed B, calls=%d", calls)
				}
				verify("b")
				if r := run("retry"); !r.CooldownBlocked || r.AccountEmail != "b@example.com" || calls != 2 {
					t.Errorf("B limit missed, calls=%d", calls)
				}
				project(src, "a")
				if r := run("retry-a"); !r.CooldownBlocked || r.AccountEmail != aid.Email || calls != 2 {
					t.Error("lost A limit")
				}
			case "keychain-switch":
				if r := run("limit"); r.CooldownBlocked || r.AccountEmail != "c@example.com" {
					t.Fatal("C limit missing")
				}
				fp = "host-2"
				q.ClearRuntimeForCredentialSwitch("antigravity", "host-1", fp)
				if r := run("retry"); !r.CooldownBlocked || r.AccountEmail != "c@example.com" || calls != 1 {
					t.Errorf("wrapper lost C limit after host switch, calls=%d", calls)
				}
				verify("c")
				spec.ScopeID = "second"
				if r := run("second"); !r.CooldownBlocked || r.AccountEmail != "c@example.com" || calls != 1 {
					t.Errorf("lost C in new ScopeID, calls=%d", calls)
				}
				// A conflicting discovery must not inherit the same executable's adoption.
				spec.ScopeID = "third"
				project(src, "d")
				did, ok := ws.ReadAntigravityLocalPublicIdentity(env)
				if !ok {
					t.Fatal("missing switched account")
				}
				spec.AccountEmail, spec.AccountKeyHash = did.Email, did.AccountKeyHash
				if r := run("different"); r.CooldownBlocked || r.Status != "completed" || calls != 2 {
					t.Error("conflicting discovery inherited C")
				}
				verify("d")
				project(src, "a")
				spec.AccountEmail, spec.AccountKeyHash = aid.Email, aid.AccountKeyHash
				// A different executable must not inherit the wrapper's adoption.
				spec.ExecutablePath = filepath.Join(bin, "other")
				writeAntigravityTestFile(t, spec.ExecutablePath, "#!/bin/sh\nexit 1\n")
				if r := run("other"); r.CooldownBlocked || r.Status != "completed" || calls != 3 {
					t.Error("unrelated wrapper inherited C")
				}
				verify("a")
			default:
				expected := "a"
				if tc.independent {
					expected = "c"
				}
				if r := run("first"); r.Status != "completed" {
					t.Fatal("failed initial turn")
				}
				verify(expected)
				security("1")
				if tc.name == "unverified-home" {
					x.QuotaCooldown = NewQuotaCooldownTracker(time.Now)
					op, err := x.Start(t.Context(), spec, func(context.Context, protocol.Event) error { return nil })
					if op != nil {
						<-op.Result
					}
					if err == nil || op != nil || calls != 1 {
						t.Error("unconfirmed saved account was used during outage")
					}
					verify(expected)
					return
				}
				if tc.name == "script-switch-unknown" {
					project(src, "b")
				}
				if r := run("unknown"); r.Status != "completed" || calls != 2 {
					t.Error("confirmed login not usable during outage")
				}
				verify(expected)
				if tc.name == "script-switch-unknown" {
					project(src, "a")
				}
				security(status)
				if r := run("recovered"); r.Status != "completed" || calls != 3 {
					t.Error("failed recovery")
				}
				verify(expected)
			}
		})
	}
}

func TestAntigravityModelStoreEvidence(t *testing.T) {
	fake := buildAntigravityFakeBinary(t)
	for _, tc := range []struct {
		name              string
		resident, wrapper bool
	}{
		{"oneshot-native", false, false}, {"resident-native", true, false}, {"oneshot-wrapper", false, true}, {"resident-wrapper", true, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			bin := t.TempDir()
			agy := installAntigravityLoginCLI(t, bin, tc.wrapper)
			trace := filepath.Join(t.TempDir(), "trace")
			env := map[string]string{"HOME": t.TempDir(), "PATH": bin, "ORCA_CLI_COMMAND": mockAntigravityKeychain(t, bin), "TEST_AGY_STORE_ACP": fake, "TEST_AGY_STORE_TRACE": trace, "GEMINI_API_KEY": "fixture", "NATIVE_AGY_FAKE": "model-invoke-json"}
			writeAntigravityTestFile(t, filepath.Join(bin, "security"), "#!/bin/sh\nexit 1\n")
			for _, s := range []string{"", "-unified", "-unified-session"} {
				writeAntigravityTestFile(t, filepath.Join(ws.AntigravityUserAppDataDir(env), "antigravity-oauth-token"+s), testAntigravityOAuthPayload(t, "a@example.com", "access", "refresh"))
			}
			id, ok := ws.ReadAntigravityLocalPublicIdentity(env)
			if !ok {
				t.Fatal("missing synthetic account")
			}
			for _, account := range []string{"", "different", id.AccountKeyHash} {
				invoker := ModelInvoker{TempBase: t.TempDir(), StableWorkDir: t.TempDir(), AntigravitySessions: &AntigravitySessions{Root: t.TempDir()}, Lookup: func(context.Context, string) (ModelInvokeRuntime, bool, error) {
					return ModelInvokeRuntime{ExecutablePath: agy, Environment: env, AntigravityFileWrapper: tc.wrapper && account != "", AntigravityFileAccount: account}, true, nil
				}}
				req := ModelInvokeRequest{RuntimeType: "antigravity", Mode: ModelInvokeText, Instructions: "Test", Input: "Hello", Timeout: 10 * time.Second}
				if tc.resident {
					req.SessionKey, req.StreamDeltas = "background", true
				}
				result := invoker.Invoke(t.Context(), req)
				invoker.Close()
				got, _ := os.ReadFile(trace)
				if account == id.AccountKeyHash {
					if result.Outcome != ModelInvokeCompleted || string(got) != "3" {
						t.Errorf("confirmed file login: outcome=%s trace=%q", result.Outcome, got)
					}
				} else if result.Outcome == ModelInvokeCompleted || len(got) != 0 {
					t.Errorf("unverified login started a model: outcome=%s trace=%q", result.Outcome, got)
				}
			}
		})
	}
}

package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	lingercontext "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/context"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/registration"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	ws "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

func TestAntigravityResolvedLogin(t *testing.T) {
	fake := filepath.Join(t.TempDir(), "acp")
	cmd := exec.CommandContext(t.Context(), "go", "test", "-trimpath", "-c", "-o", fake, "../../internal/provider/native")
	cmd.Env = append(os.Environ(), "CGO_ENABLED=0")
	if b, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("fake ACP: %v %s", err, b)
	}
	for _, file := range []bool{false, true} {
		for _, opaque := range []bool{false, true} {
			t.Run(fmt.Sprintf("file-%t/opaque-%t", file, opaque), func(t *testing.T) {
				runResolvedLogin(t, fake, file, opaque)
			})
		}
	}
}

func runResolvedLogin(t *testing.T, fake string, file, opaque bool) {
	bin, work := t.TempDir(), t.TempDir()
	live, trace, record := filepath.Join(work, "live"), filepath.Join(work, "trace"), filepath.Join(work, "frames")
	put := func(p, s string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(p), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(s), 0700); err != nil {
			t.Fatal(err)
		}
	}
	put(filepath.Join(bin, "security"), "#!/bin/sh\nexit 0\n")
	orca := filepath.Join(bin, "orca")
	put(orca, `#!/bin/sh
echo '{"ok":true,"result":{"activeAccountId":"host","accounts":[{"id":"host","subject":"host","email":"host@example.com"}],"currentAccount":{"subject":"host","email":"host@example.com","identityKnown":true}}}'
`)
	t.Setenv("PATH", bin)
	ws.InvalidateAntigravityOrcaIdentityCache()
	t.Cleanup(ws.InvalidateAntigravityOrcaIdentityCache)
	env := map[string]string{"HOME": t.TempDir(), "PATH": bin, "ORCA_CLI_COMMAND": orca, "GEMINI_API_KEY": "fixture", "FAKE": fake, "LIVE": live, "TRACE": trace, "AGY_FAKE_RECORD": record}
	token := "antigravity-oauth-token"
	grant := `{"sub":"file","email":"file@example.com","refresh_token":"fixture"}`
	if opaque {
		token += "-unified"
		grant = "opaque-fixture"
	}
	put(filepath.Join(ws.AntigravityUserAppDataDir(env), token), grant)
	env["TOKEN"] = token
	install := func(force bool) {
		put(filepath.Join(bin, "agy"), fmt.Sprintf(`#!/bin/sh
if [ "$1" = --version ];then echo 'agy 1.6.4';exit 0;fi
grant=0
kind=acp
for arg;do
 case "$prev" in
 --gemini-dir|--gemini_dir)
  if [ -s "$arg/antigravity-cli/$TOKEN" ];then grant=1;fi
  case "$PWD" in */workspace) kind=probe;; esac
  if [ "$prev" = --gemini_dir ];then kind=print;fi;;
 --settings) kind=key;;
 esac
 prev=$arg
done
echo "$kind$grant" >> "$TRACE"
export NATIVE_AGY_FAKE=signed-out-quota
if [ -f "$LIVE" ] && { [ "%t" = false ] || [ "$grant" = 1 ]; };then
 export NATIVE_AGY_FAKE=midturn-quota-429-after-text
 if [ "$kind" = print ];then export NATIVE_AGY_FAKE=model-invoke-json;fi
elif [ "$kind" = print ];then export NATIVE_AGY_FAKE=signed-out
elif [ "$kind" = key ];then export NATIVE_AGY_FAKE=model-invoke-json
fi
exec "$FAKE" "$@"
`, force))
	}
	install(file)
	opts := provider.DiscoveryOptions{Runtimes: []string{"antigravity"}, Environment: env, TempBase: t.TempDir(), Timeout: 10 * time.Second}
	catalog := lingercontext.NewProviderCatalog(nil)
	resolver := lingercontext.ExecutionResolver{
		ProviderLookup:  catalog.Lookup,
		WorkspaceGrants: map[string]lingercontext.WorkspaceGrant{"grant": {GrantID: "grant", TenantID: "tenant", Path: work}},
		Views:           runtimeIdentityTestViews{root: work},
		Registrations:   map[string]lingercontext.RegistrationBinding{"reg": {RegistrationID: "reg", TenantID: "tenant", OwnerActorID: "owner", ProviderType: "antigravity", Status: registration.StatusOnline}},
	}
	var discovered provider.DiscoveryResult
	count := func(s string) int { b, _ := os.ReadFile(record); return bytes.Count(b, []byte(s)) }
	publish := func() {
		t.Helper()
		var err error
		if len(discovered.Diagnostics) == 0 {
			discovered, err = provider.Discover(t.Context(), opts)
		} else {
			discovered, err = provider.RefreshRuntimeAuthentication(t.Context(), discovered, opts)
		}
		if err != nil || len(discovered.Diagnostics) != 1 || discovered.Diagnostics[0].Status != "ready" {
			t.Fatalf("discovery unavailable: %v", err)
		}
		installs, _ := providerInstallations(discovered, env, "")
		catalog.Replace(installs)
	}
	publish()
	if d := discovered.Diagnostics[0]; d.AntigravityLoginSource != ws.AntigravityStorageAPIKey || !d.AntigravityFileRetry || count("authenticate") != 1 || count("session/prompt") != 0 {
		t.Fatal("expected two challenges and a key-only discovery")
	}
	now := time.Now()
	clock := func() time.Time { return now }
	x := provider.Executor{RuntimeHomeRoot: t.TempDir(), TempBase: t.TempDir(), QuotaCooldown: provider.NewQuotaCooldownTracker(clock), Now: clock}
	probes := func(file bool) string {
		if file {
			return "probe0\nprobe1\n"
		}
		return "probe0\n"
	}
	turn := func(scope, email, stage string, blocked bool) {
		t.Helper()
		spec, err := resolver.Resolve(t.Context(), protocol.Command{
			TenantID: "tenant", RegistrationID: "reg", AssignmentRevision: 1, WorkspaceGrantID: "grant",
			RuntimeType: "antigravity", AgentID: "agent", OperationID: "turn", ContextViewRef: json.RawMessage(`{"receipt_ref":"r1"}`),
		}, json.RawMessage(`{"kind":"run.start","runtime":{"type":"antigravity","model":"gemini-pro"},"input":{"type":"text","text":"test"}}`))
		if err != nil {
			t.Fatal(err)
		}
		spec.ScopeID, spec.TaskID = scope, "task"

		d := discovered.Diagnostics[0]
		if spec.AntigravityFileLogin != d.AntigravityFileLogin || spec.AntigravityLoginSource != d.AntigravityLoginSource || spec.AntigravityFileRetry != d.AntigravityFileRetry {
			t.Fatal("lost login on route to executor")
		}
		put(trace, "")
		auth, n := count("authenticate"), count("session/prompt")
		op, err := x.Start(t.Context(), spec, func(context.Context, protocol.Event) error { return nil })
		if stage == "unknown" {
			launches, _ := os.ReadFile(trace)
			if !errors.Is(err, ws.ErrAntigravityLoginUnavailable) || string(launches) != "probe0\n" || count("session/prompt") != n || count("authenticate") != auth {
				t.Fatalf("unverified store used for a turn, launches=%q", launches)
			}
			return
		}
		if stage == "changed" {
			launches, _ := os.ReadFile(trace)
			if !errors.Is(err, ws.ErrAntigravityLoginUnavailable) || len(launches) != 0 || count("session/prompt") != n || count("authenticate") != auth {
				t.Fatal("unvalidated script received a login")
			}
			return
		}
		if err != nil {
			t.Fatal(err)
		}
		r := <-op.Result
		launches, _ := os.ReadFile(trace)
		prompts, keys := count("session/prompt")-n, count("authenticate")-auth
		t.Logf("stage=%s launches=%v prompts=%d keys=%d blocked=%t report=%q", stage, strings.Fields(string(launches)), prompts, keys, r.CooldownBlocked, r.AccountEmail)
		wantPrompts, wantKeys := 1, 0
		if blocked {
			wantPrompts = 0
		}
		if stage == "key" {
			wantKeys = 1
		}
		wantLaunch := stage + "\n"
		if stage == "key" {
			wantLaunch = "probe0\nprobe1\nacp0\n"
		} else if d.AntigravityFileRetry {
			wantLaunch = probes(stage == "acp1") + wantLaunch
		}
		if r.FailureCode != "rate_limited" || r.QuotaLimit == nil || r.CooldownBlocked != blocked ||
			r.AccountEmail != email || r.QuotaLimit.AccountEmail != email || keys != wantKeys || prompts != wantPrompts ||
			string(launches) != wantLaunch {
			t.Errorf("wrong login or limit for %s", stage)
		}
	}
	m := provider.ModelInvoker{TempBase: t.TempDir(), StableWorkDir: t.TempDir(), AntigravitySessions: &provider.AntigravitySessions{Root: t.TempDir()}, Lookup: modelRuntimeLookup(catalog)}
	t.Cleanup(m.Close)
	background := func(session string, wantFile bool) {
		t.Helper()
		put(trace, "")
		key := session
		if session == "key" {
			key = "reuse"
		}
		ans := m.Invoke(t.Context(), provider.ModelInvokeRequest{
			RuntimeType: "antigravity", Mode: provider.ModelInvokeText, Instructions: "Test", Input: "Test",
			SessionKey: key, StreamDeltas: key != "", Timeout: 10 * time.Second,
		})
		b, _ := os.ReadFile(trace)
		stages := string(b)
		t.Logf("session=%t result=%s launches=%v", session != "", ans.Outcome, strings.Fields(stages))
		if session == "unknown" {
			if ans.Outcome != provider.ModelInvokeRuntimeUnavailable || stages != "probe0\n" {
				t.Fatal("unverified store used for a background call")
			}
			return
		}
		if session == "key" {
			if ans.Outcome != provider.ModelInvokeCompleted || stages != "probe0\nprobe1\nprint0\nkey0\n" {
				t.Error("expected key only after two challenges and signed-out print")
			}
			return
		}
		if session == "changed" {
			if ans.Outcome != provider.ModelInvokeRuntimeUnavailable || len(b) != 0 {
				t.Fatal("background launched an unverified script")
			}
			return
		}
		want := "print0"
		if wantFile {
			want = "print1"
		}
		if discovered.Diagnostics[0].AntigravityFileRetry {
			want = probes(wantFile) + want
		}
		if ans.Outcome != provider.ModelInvokeCompleted || ans.StatefulSession != (session != "") || strings.Contains(stages, "key") || stages != want+"\n" {
			t.Error("background used a different login")
		}
	}
	scope := t.Name()
	t.Cleanup(func() {
		_, _ = native.StopParkedResidentsForContext(scope)
		_, _ = native.StopParkedResidentsForContext(scope + "-new")
	})
	if !opaque {
		turn(scope, "", "key", false)
		background("key", false)
	}
	put(filepath.Join(bin, "security"), "#!/bin/sh\nexit 1\n")
	ws.InvalidateAntigravityOrcaIdentityCache()
	turn(scope, "", "unknown", false)
	background("unknown", false)
	put(filepath.Join(bin, "security"), "#!/bin/sh\nexit 0\n")
	ws.InvalidateAntigravityOrcaIdentityCache()
	put(live, "ok")
	who := func(force bool) (string, string) {
		if !force {
			return "host@example.com", "acp0"
		}
		if opaque {
			return "", "acp1"
		}
		return "file@example.com", "acp1"
	}
	email, stage := who(file)
	background("", file)
	background("reuse", file)
	turn(scope, email, stage, false)
	turn(scope+"-new", email, stage, true)
	publish()
	turn(scope, email, stage, true)
	install(!file)
	// An auth-only refresh cannot validate an executable replaced in place.
	publish()
	turn(scope, "", "changed", false)
	background("changed", !file)
	discovered = provider.DiscoveryResult{}
	publish()
	email, stage = who(!file)
	turn(scope, email, stage, false)
	background("reuse", !file)
	publish()
	turn(scope+"-new", email, stage, true)
}

package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/gitgateway"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process/sandbox"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

func TestGitGatewayServiceLifecycleAndFailClosedDefault(t *testing.T) {
	svc := NewGitGatewayService(GitGatewayServiceOptions{
		Tokens: gitgateway.NewStaticPATSource("github_pat_unit_test_1234567890"),
	})
	defer svc.Close()

	if repos := svc.AllowedRepos(); len(repos) != 0 {
		t.Fatalf("disabled service must report empty AllowedRepos, got %v", repos)
	}
	if binding, err := svc.BindOperation("op-1", "agent-1", false); err != nil || binding != nil {
		t.Fatalf("disabled service BindOperation = (%v, %v), want (nil, nil)", binding, err)
	}

	svc.UpdatePolicy(gitgateway.Policy{
		Enabled:      true,
		AllowedRepos: []string{"oldwinter/linger"},
	})
	repos := svc.AllowedRepos()
	if len(repos) != 1 || repos[0] != "oldwinter/linger" {
		t.Fatalf("AllowedRepos = %v, want [oldwinter/linger]", repos)
	}

	binding, err := svc.BindOperation("op-2", "agent-1", true)
	if err != nil || binding == nil {
		t.Fatalf("enabled BindOperation = (%v, %v)", binding, err)
	}
	if !strings.HasPrefix(binding.GitBaseURL, "http://127.0.0.1:") || !strings.HasPrefix(binding.CapabilityToken, "lx_gitcap_") || !binding.ReadOnlySweep {
		t.Fatalf("unexpected binding: %+v", binding)
	}
	binding.Release()

	svc.Close()
	if len(svc.AllowedRepos()) != 0 {
		t.Fatal("closed service still reports repository access")
	}
	if binding2, err := svc.BindOperation("op-3", "agent-1", false); err != nil || binding2 != nil {
		t.Fatalf("closed service BindOperation = (%v, %v), want (nil, nil)", binding2, err)
	}
}

func TestGitGatewayOperationLifecycle(t *testing.T) {
	for _, tc := range []struct {
		name           string
		enabled, sweep bool
		terminal       string
	}{
		{"disabled", false, false, protocol.EventOperationCompleted},
		{"enabled", true, false, protocol.EventOperationCompleted},
		{"sweep", true, true, protocol.EventOperationCompleted},
		{"cancelled", true, false, protocol.EventOperationCancelled},
		{"startup_failure", true, false, protocol.EventOperationFailed},
	} {
		t.Run(tc.name, func(t *testing.T) {
			stream := &fakeStream{}
			workspace, home := t.TempDir(), t.TempDir()
			env := map[string]string{"HOME": home}
			if tc.sweep {
				env[permission.EnvPolicyMode] = string(permission.PolicyModeReadOnlySweep)
			}
			release := make(chan struct{})
			finish := sync.OnceFunc(func() { close(release) })
			t.Cleanup(finish)
			profiles := make(chan native.Profile, 1)
			var opts GitGatewayServiceOptions
			if tc.enabled {
				opts.Policy = gitgateway.Policy{Enabled: true, AllowedRepos: []string{"fixture/project"}}
				opts.Tokens = gitgateway.NewStaticPATSource("fixture-only")
			}
			d, err := newTestDaemon(t, Options{
				ComputerID: "computer-1", ControlPlane: fakeControlPlane{stream: stream}, IdentityStore: fakeStore{},
				GitGateway: opts,
				OperationResolver: funcOperationResolver(func(ctx context.Context, cmd protocol.Command, raw json.RawMessage) (provider.OperationSpec, error) {
					spec, err := (fakeOperationResolver{}).Resolve(ctx, cmd, raw)
					spec.WorkingDirectory, spec.Environment = workspace, env
					return spec, err
				}),
				Executor: provider.Executor{TempBase: t.TempDir(), NewBackend: func(_ string, p native.Profile) (native.Runtime, error) {
					profiles <- p
					if tc.terminal == protocol.EventOperationFailed {
						return nil, errors.New("synthetic startup failure")
					}
					return heldBackend{release: release}, nil
				}},
			})
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(d.gitGateway.Close)
			d.operationStream = stream
			if tc.sweep {
				installFixtureGitUpstream(t, d.gitGateway)
			}
			start := daemonOperationStart("operation-git", "agent-1")
			if err := d.handleOperationStart(t.Context(), stream, start); err != nil {
				t.Fatal(err)
			}
			var profile native.Profile
			select {
			case profile = <-profiles:
			case <-time.After(5 * time.Second):
				t.Fatal("operation did not reach the provider")
			}
			proxy := d.gitGateway.proxy
			if tc.enabled {
				if profile.Env["GITHUB_API_URL"] != proxy.BaseURL()+"/api" {
					t.Fatal("provider did not receive the operation capability")
				}
				if profile.Env["GH_TOKEN"] != "" {
					t.Fatal("provider received an unsafe GH_TOKEN")
				}
				if tc.terminal != protocol.EventOperationFailed && proxy.ActiveLeaseCount() != 1 {
					t.Fatal("expected one active lease while provider is running")
				}
			} else if proxy != nil || profile.Env["GH_TOKEN"] != "" || profile.Env["GITHUB_API_URL"] != "" {
				t.Fatal("default operation started a Git gateway")
			}
			if tc.sweep {
				checkSweepGitDiscovery(t, profile.Env, proxy.BaseURL())
			}
			if tc.terminal == protocol.EventOperationCancelled {
				cancel := start
				cancel.Type, cancel.CommandID = protocol.CommandOperationCancel, "cancel-git"
				if err := d.handleOperationCancel(cancel); err != nil {
					t.Fatal(err)
				}
				// Keep the backend open until the operation capability is gone.
				for deadline := time.Now().Add(2 * time.Second); proxy.ActiveLeaseCount() != 0; {
					if time.Now().After(deadline) {
						t.Fatal("cancellation waited for provider teardown to revoke the lease")
					}
					time.Sleep(time.Millisecond)
				}
			}
			finish()
			awaitAcceptedOperationEvent(t, stream, start.OperationID, tc.terminal)
			d.WaitForOperations()
			if proxy.ActiveLeaseCount() != 0 {
				t.Fatal("operation left a live capability")
			}
		})
	}
}

// Model a bare repository's discovery endpoint entirely on loopback.
func installFixtureGitUpstream(t *testing.T, svc *GitGatewayService) {
	t.Helper()
	root := t.TempDir()
	info := filepath.Join(root, "fixture", "project.git", "info")
	if err := os.MkdirAll(info, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(info, "refs"), []byte("fixture"), 0o600); err != nil {
		t.Fatal(err)
	}
	upstream := httptest.NewServer(http.FileServer(http.Dir(root)))
	t.Cleanup(upstream.Close)
	proxy, err := gitgateway.NewProxy(gitgateway.ProxyOptions{
		Policy: svc.policy, Tokens: svc.tokens, Transport: upstream.Client().Transport,
		GitUpstreamBaseURL: upstream.URL, APIUpstreamBaseURL: upstream.URL,
	})
	if err != nil {
		t.Fatal(err)
	}
	svc.proxy = proxy
}

func checkSweepGitDiscovery(t *testing.T, env map[string]string, base string) {
	t.Helper()
	if env["GIT_CONFIG_KEY_2"] != "url."+base+"/git/.insteadOf" {
		t.Fatal("provider Git URL does not route to the fixture proxy")
	}
	for service, want := range map[string]int{"git-upload-pack": http.StatusOK, "git-receive-pack": http.StatusForbidden} {
		req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, base+"/git/fixture/project.git/info/refs?service="+service, nil)
		if err != nil {
			t.Fatal(err)
		}
		token := ""
		for i := 0; i < 16; i++ {
			if strings.HasPrefix(env[fmt.Sprintf("GIT_CONFIG_VALUE_%d", i)], "Authorization: Bearer ") {
				token = strings.TrimPrefix(env[fmt.Sprintf("GIT_CONFIG_VALUE_%d", i)], "Authorization: Bearer ")
				break
			}
		}
		if token == "" {
			t.Fatal("provider did not receive a capability token in git config")
		}
		req.Header.Set("Authorization", "Bearer "+token)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != want {
			t.Fatalf("%s status %d, want %d", service, resp.StatusCode, want)
		}
	}
}

func TestGitGatewayPassportOnReplayAndInventory(t *testing.T) {
	stream := &fakeStream{}
	passport := sandbox.BuildPassport(sandbox.Capabilities{Available: true, Backend: sandbox.BackendSeatbelt}, &sandbox.Policy{}, false, []string{"stale/repo"})
	raw := mustJSON([]provider.RuntimeDiagnostic{{Type: "codex", Status: "ready", Health: &provider.RuntimeHealth{SandboxPassport: &passport}}})
	d, err := newTestDaemon(t, Options{
		ComputerID: "computer-1", ControlPlane: fakeControlPlane{stream: stream}, IdentityStore: fakeStore{},
		OperationResolver: fakeOperationResolver{}, RuntimeDiagnostics: raw,
		GitGateway: GitGatewayServiceOptions{Policy: gitgateway.Policy{
			Enabled: true, AllowedRepos: []string{"Fixture/Project", "fixture/other"}, DeniedRepos: []string{"fixture/other"},
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(d.gitGateway.Close)
	d.runtimeHealth.Store(true)
	d.sandboxPassport.Store(true)
	if err := d.activateStreamAndReplay(t.Context(), stream, nil, false, 1); err != nil {
		t.Fatal(err)
	}
	check := func(count int, repos ...string) {
		t.Helper()
		events := stream.snapshotEvents()
		if len(events) != count || events[count-1].Type != protocol.EventRuntimeDiagnostics {
			t.Fatalf("expected %d diagnostics events, got %d", count, len(events))
		}
		var diagnostics []provider.RuntimeDiagnostic
		if err := json.Unmarshal(events[count-1].Payload, &diagnostics); err != nil {
			t.Fatal(err)
		}
		p := diagnostics[0].Health.SandboxPassport
		if p == nil || p.Enforced || !slices.Equal(p.GitGatewayRepos, repos) {
			t.Fatalf("unexpected runtime passport: %+v", p)
		}
	}
	check(1, "fixture/project")
	d.gitGateway.UpdatePolicy(gitgateway.Policy{})
	if err := d.UpdateRuntimeInventory(t.Context(), []string{"codex"}, raw, nil); err != nil {
		t.Fatal(err)
	}
	check(2)
}

func TestFilterGatewayDiagnosticsGatesSandboxPassport(t *testing.T) {
	passport := sandbox.BuildPassport(sandbox.Capabilities{Available: true, Backend: sandbox.BackendSeatbelt}, nil, false, []string{"oldwinter/linger"})
	diags := []provider.RuntimeDiagnostic{{
		Type:   "codex",
		Status: "ready",
		Health: &provider.RuntimeHealth{
			Overall:         provider.HealthStateHealthy,
			Trigger:         provider.HealthTriggerStartup,
			SandboxPassport: &passport,
		},
	}}
	raw, err := json.Marshal(diags)
	if err != nil {
		t.Fatal(err)
	}

	// When runtime_health is allowed but sandbox_passport is NOT negotiated,
	// sandbox_passport must be stripped while preserving health.
	gates := diagnosticGates{dynamicEfforts: true, availableVersion: true, byokConcurrency: true, runtimeIdentity: true, runtimeHealth: true, dshRuntime: true}
	stripped, changed := filterGatewayDiagnosticsJSON(raw, gates)
	if !changed {
		t.Fatal("expected sandbox_passport to be stripped when feature not negotiated")
	}
	if strings.Contains(string(stripped), "sandbox_passport") {
		t.Fatalf("sandbox_passport remained after stripping: %s", stripped)
	}
	if !strings.Contains(string(stripped), `"overall_state"`) {
		t.Fatalf("health was unexpectedly removed: %s", stripped)
	}

	// When sandbox_passport IS negotiated, it must be preserved intact.
	gates.sandboxPassport = true
	kept, changed2 := filterGatewayDiagnosticsJSON(raw, gates)
	if changed2 {
		t.Fatal("expected diagnostics unchanged when sandbox_passport negotiated")
	}
	if !strings.Contains(string(kept), `"sandbox_passport"`) {
		t.Fatalf("sandbox_passport missing when negotiated: %s", kept)
	}
}

func TestPassportNegotiationRequiresHealthAndResetsOnDisconnect(t *testing.T) {
	const health = `"health":{"sandbox_passport":{"backend":"none","enforced":false}}`
	raw := json.RawMessage(`[{"type":"codex",` + health + `},{"type":"dsh"}]`)
	registrations := []transport.RegistrationObservation{
		{ProviderType: "codex", RuntimeDiagnostics: json.RawMessage(`{"type":"codex",` + health + `}`)},
		{ProviderType: "codex", RuntimeDiagnostics: json.RawMessage(`{` + health + `}`)},
		{ProviderType: "dsh"},
	}
	for _, tc := range []struct {
		name                     string
		features                 []string
		wantHealth, wantPassport bool
	}{
		{"legacy", nil, false, false},
		{"passport_only", []string{serviceFeatureSandboxPassport}, false, false},
		{"health_only", []string{serviceFeatureRuntimeHealth}, true, false},
		{"both", []string{serviceFeatureRuntimeHealth, serviceFeatureSandboxPassport}, true, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			stream := &fakeStream{}
			d, err := newTestDaemon(t, Options{
				ComputerID: "computer-1", ControlPlane: fakeControlPlane{stream: stream}, IdentityStore: fakeStore{},
				OperationResolver: fakeOperationResolver{}, RuntimeDiagnostics: raw,
			})
			if err != nil {
				t.Fatal(err)
			}
			welcome := protocol.Command{ConnectionEpoch: 1, HeartbeatIntervalMs: 60000, ServiceFeatures: tc.features}
			if err := d.acceptRunnerWelcome(t.Context(), t.Context(), stream, welcome, 0); err != nil {
				t.Fatal(err)
			}
			defer d.heartbeat.stop()
			gates := d.diagnosticGates()
			if gates.runtimeHealth != tc.wantHealth || gates.sandboxPassport != tc.wantPassport {
				t.Fatalf("unexpected negotiated gates: %+v", gates)
			}
			check := func(payload json.RawMessage) {
				t.Helper()
				if strings.Contains(string(payload), `"health"`) != tc.wantHealth ||
					strings.Contains(string(payload), `"sandbox_passport"`) != tc.wantPassport ||
					strings.Contains(string(payload), `"dsh"`) {
					t.Fatalf("unexpected diagnostics: %s", payload)
				}
			}
			if err := d.UpdateRuntimeInventory(t.Context(), []string{"codex", "dsh"}, raw, nil); err != nil {
				t.Fatal(err)
			}
			count := 0
			for _, event := range stream.snapshotEvents() {
				if event.Type == protocol.EventRuntimeDiagnostics {
					check(event.Payload)
					count++
				}
			}
			want := 1
			if tc.wantHealth {
				want++ // Post-welcome replay restores the negotiated fields.
			}
			if count != want {
				t.Fatalf("got %d replay and update frames, want %d", count, want)
			}
			gates.dshRuntime = true
			check(mustFilterDiagnosticsWithoutDSH(raw, gates))
			gates.dshRuntime = false
			filtered := filterGatewayRegistrationObservations(registrations, gates)
			if len(filtered) != 2 {
				t.Fatalf("got %d registration rows, want 2", len(filtered))
			}
			for _, registration := range filtered {
				check(registration.RuntimeDiagnostics)
			}
			d.clearDiagnosticsStream(stream)
			if got := d.diagnosticGates(); got != (diagnosticGates{}) {
				t.Fatalf("disconnect retained gates: %+v", got)
			}
		})
	}
}

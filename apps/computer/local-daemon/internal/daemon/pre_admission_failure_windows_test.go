//go:build windows

package daemon

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/clicredential"
	lingercontext "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/context"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/registration"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	"golang.org/x/sys/windows"
)

type staticContextViews struct {
	workspace string
}

func (v staticContextViews) ValidatedView(context.Context, string, json.RawMessage) (lingercontext.ViewRecord, error) {
	return lingercontext.ViewRecord{WorkspacePath: v.workspace}, nil
}

func setDaemonTestSDDL(t *testing.T, target, sddl string) {
	t.Helper()
	sd, err := windows.SecurityDescriptorFromString(sddl)
	if err != nil {
		t.Fatalf("SecurityDescriptorFromString: %v", err)
	}
	dacl, _, err := sd.DACL()
	if err != nil {
		t.Fatalf("DACL: %v", err)
	}
	if err := windows.SetNamedSecurityInfo(
		target,
		windows.SE_FILE_OBJECT,
		windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION,
		nil, nil, dacl, nil,
	); err != nil {
		t.Fatalf("SetNamedSecurityInfo(%s): %v", target, err)
	}
}

func restoreDaemonTestACLOnCleanup(t *testing.T, paths ...string) {
	t.Helper()
	t.Cleanup(func() {
		sd, err := privatefs.SecurityDescriptor()
		if err != nil {
			return
		}
		dacl, _, err := sd.DACL()
		if err != nil {
			return
		}
		for _, p := range paths {
			_ = windows.SetNamedSecurityInfo(
				p,
				windows.SE_FILE_OBJECT,
				windows.DACL_SECURITY_INFORMATION|windows.UNPROTECTED_DACL_SECURITY_INFORMATION,
				nil, nil, dacl, nil,
			)
		}
	})
}

func newRealWindowsCLIResolverDaemon(t *testing.T, workspace string) (*Daemon, *fakeStream) {
	t.Helper()
	credStore, err := clicredential.Open(filepath.Join(t.TempDir(), "agent-cli-credentials"))
	if err != nil {
		t.Fatalf("clicredential.Open: %v", err)
	}
	profile := clicredential.Profile{URL: "https://teamhub.example", TenantID: "tenant", AgentID: "agent-1"}
	if _, err := credStore.Put("tenant", "agent-1", profile, "th_agent_"+strings.Repeat("a", 43), 1); err != nil {
		t.Fatalf("credStore.Put: %v", err)
	}

	resolver := lingercontext.ExecutionResolver{
		TeamHubCLIBin: "/trusted/release/cli",
		Providers: map[string]lingercontext.ProviderInstallation{
			"pi": {Type: "pi", ExecutablePath: "/trusted/pi", Environment: map[string]string{"PATH": "/bin"}},
		},
		WorkspaceGrants: map[string]lingercontext.WorkspaceGrant{
			"grant": {GrantID: "grant", TenantID: "tenant", Path: workspace},
		},
		Registrations: map[string]lingercontext.RegistrationBinding{
			"registration": {
				RegistrationID: "registration",
				TenantID:       "tenant",
				OwnerActorID:   "owner",
				ProviderType:   "pi",
				Status:         registration.StatusOnline,
			},
		},
		CLICredentials: credStore,
		Views:          staticContextViews{workspace: workspace},
	}

	stream := &fakeStream{}
	d, err := newTestDaemon(t, Options{
		ComputerID:        "computer-1",
		ControlPlane:      fakeControlPlane{stream: stream},
		IdentityStore:     fakeStore{},
		OperationResolver: resolver,
		CLICredentials:    credStore,
		RuntimeDiagnostics: json.RawMessage(
			`[{"type":"pi","status":"ready","protocol":"rpc","version":"1.5.2","checked_at":"2026-12-28T00:00:00Z","models":[]}]`,
		),
	})
	if err != nil {
		t.Fatalf("newTestDaemon: %v", err)
	}
	d.runtimeFailureDetail.Store(true)
	return d, stream
}

func TestParkedPiProviderPrepareDoesNotMutateLegacyCLIDACL(t *testing.T) {
	var logBuf bytes.Buffer
	prevLogger := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelDebug})))
	t.Cleanup(func() { slog.SetDefault(prevLogger) })

	workspace := filepath.Join(t.TempDir(), "parked-compose-workspace")
	cliDir := filepath.Join(workspace, ".teamhub", "cli")
	if err := os.MkdirAll(cliDir, 0o700); err != nil {
		t.Fatalf("mkdir cliDir: %v", err)
	}
	cfgPath := filepath.Join(cliDir, "config.json")
	if err := os.WriteFile(cfgPath, []byte(`{"version":1}`+"\n"), 0o600); err != nil {
		t.Fatalf("write config.json: %v", err)
	}
	restoreDaemonTestACLOnCleanup(t, cliDir, cfgPath)

	userSID, err := privatefs.CurrentSID()
	if err != nil {
		t.Fatalf("CurrentSID: %v", err)
	}
	// Poison .teamhub/cli with legacy non-OICI DACLs so config.json has 0 ACEs.
	for _, rights := range []string{"FRFX", "FA"} {
		setDaemonTestSDDL(t, cliDir, fmt.Sprintf("O:%sD:P(A;;%s;;;%s)(A;;FA;;;SY)", userSID.String(), rights, userSID.String()))
	}

	d, _ := newRealWindowsCLIResolverDaemon(t, workspace)
	cmd := protocol.Command{
		CommandID:           "cmd-parked-1",
		TenantID:            "tenant",
		AgentID:             "agent-1",
		RegistrationID:      "registration",
		AssignmentRevision:  1,
		WorkspaceGrantID:    "grant",
		ExecutionContextKey: `["meta","agent-1","room","room-1"]`,
		RuntimeType:         "pi",
		ContextViewRef:      json.RawMessage(`{"view_digest":"digest-1"}`),
	}
	req := providerPrepareRequest{
		PrepareID: "prep-1",
		Runtime:   json.RawMessage(`{"type":"pi","model":"local/model"}`),
		Session:   json.RawMessage(`{"provider":"pi","sessionId":"sess-1","lingerMaterialized":true}`),
	}

	_, outcome, _ := d.resolveProviderPrepareSpec(t.Context(), cmd, req, true)
	if outcome != "already_ready" {
		t.Fatalf("parkedOnly resolve outcome = %q, want already_ready", outcome)
	}
	if strings.Contains(logBuf.String(), "linger.context.windows_acl_repaired") {
		t.Fatalf("parkedOnly compose must not repair or mutate Context View ACLs:\n%s", logBuf.String())
	}

	// Confirm config.json was left completely untouched at 0 ACEs.
	sd, err := windows.GetNamedSecurityInfo(cfgPath, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		t.Fatalf("GetNamedSecurityInfo: %v", err)
	}
	dacl, _, err := sd.DACL()
	if err != nil || dacl == nil || dacl.AceCount != 0 {
		t.Fatalf("expected parkedOnly compose to leave 0-ACE config.json untouched, got dacl=%v err=%v", dacl, err)
	}
}

func TestPreAdmissionResolveAndProviderPrepareNeverLeakLocalPaths(t *testing.T) {
	var logBuf bytes.Buffer
	prevLogger := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelDebug})))
	t.Cleanup(func() { slog.SetDefault(prevLogger) })

	const secretDirName = "secret-local-tenant-dir-xyz"
	workspace := filepath.Join(t.TempDir(), secretDirName)
	cliDir := filepath.Join(workspace, ".teamhub", "cli")
	if err := os.MkdirAll(cliDir, 0o700); err != nil {
		t.Fatalf("mkdir cliDir: %v", err)
	}
	cfgPath := filepath.Join(cliDir, "config.json")
	if err := os.WriteFile(cfgPath, []byte(`{"version":1}`+"\n"), 0o600); err != nil {
		t.Fatalf("write config.json: %v", err)
	}
	restoreDaemonTestACLOnCleanup(t, cliDir, cfgPath)

	userSID, err := privatefs.CurrentSID()
	if err != nil {
		t.Fatalf("CurrentSID: %v", err)
	}
	// Explicit DENY ACE causes an unrecoverable os.ErrPermission through openContextFile.
	setDaemonTestSDDL(t, cfgPath, fmt.Sprintf("O:%sD:P(D;;FR;;;%s)(A;;FA;;;SY)", userSID.String(), userSID.String()))

	d, stream := newRealWindowsCLIResolverDaemon(t, workspace)

	// 1. Writable operation.start -> must emit Stage="operation_admission",
	// reason=permission_denied, and ZERO local path in wire message or logs.
	cmd := protocol.Command{
		Type:                protocol.CommandOperationStart,
		CommandID:           "cmd-op-deny",
		OperationID:         "op-deny-1",
		TenantID:            "tenant",
		AgentID:             "agent-1",
		RegistrationID:      "registration",
		AssignmentRevision:  1,
		WorkspaceGrantID:    "grant",
		ExecutionContextKey: `["meta","agent-1","room","room-1"]`,
		RuntimeInstanceID:   "inst-1",
		RuntimeType:         "pi",
		OperationKind:       "run.start",
		ContextViewRef:      json.RawMessage(`{"view_digest":"digest-1"}`),
		Payload:             json.RawMessage(`{"kind":"run.start","runtime":{"type":"pi"},"session":{"provider":"pi","sessionId":"s-1","lingerMaterialized":true},"input":{"type":"text","text":"hi"}}`),
	}
	if err := d.handleOperationStart(t.Context(), stream, cmd); err != nil {
		t.Fatalf("handleOperationStart() error = %v", err)
	}

	events := stream.snapshotEvents()
	if len(events) != 1 || events[0].Type != protocol.EventOperationFailed {
		t.Fatalf("expected single operation.failed event, got %+v", events)
	}
	if events[0].Stage != "operation_admission" {
		t.Fatalf("event.Stage = %q, want operation_admission", events[0].Stage)
	}
	var payload struct {
		Message string                            `json:"message"`
		Failure *provider.RuntimeExecutionFailure `json:"failure"`
	}
	if err := json.Unmarshal(events[0].Payload, &payload); err != nil {
		t.Fatalf("unmarshal payload: %v", err)
	}
	wantDetail := "stage=operation_resolve; code=RUNTIME_EXECUTION_FAILED; reason=permission_denied"
	if payload.Failure == nil || payload.Failure.Detail != wantDetail {
		t.Fatalf("failure = %+v, want detail %q", payload.Failure, wantDetail)
	}
	if strings.Contains(payload.Message, secretDirName) || strings.Contains(payload.Message, `:\`) {
		t.Fatalf("wire message leaked local path: %q", payload.Message)
	}

	// 2. Non-parked provider_prepare -> reason sent in runner.provider.prepared
	// must NOT contain any local filesystem path.
	req := providerPrepareRequest{
		PrepareID: "prep-2",
		Runtime:   json.RawMessage(`{"type":"pi","model":"local/model"}`),
		Session:   json.RawMessage(`{"provider":"pi","sessionId":"sess-1","lingerMaterialized":true}`),
	}
	_, outcome, reason := d.resolveProviderPrepareSpec(t.Context(), cmd, req, false)
	if outcome != "not_eligible" {
		t.Fatalf("non-parked resolve outcome = %q, want not_eligible", outcome)
	}
	if reason != "Operation resolve failed: permission_denied" {
		t.Fatalf("provider_prepare reason = %q, want structured path-free reason", reason)
	}
	if strings.Contains(reason, secretDirName) || strings.Contains(reason, `:\`) {
		t.Fatalf("provider_prepare reason leaked local path: %q", reason)
	}

	if strings.Contains(logBuf.String(), secretDirName) {
		t.Fatalf("daemon logs leaked local path %q:\n%s", secretDirName, logBuf.String())
	}
}

func TestWindowsProviderPrepareUnsafeTempBaseNeverLeaksLocalPath(t *testing.T) {
	var logBuf bytes.Buffer
	prevLogger := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelDebug})))
	t.Cleanup(func() { slog.SetDefault(prevLogger) })

	const secretFixtureName = "Program Files (x86) secret-temp-fixture"
	outer := filepath.Join(t.TempDir(), secretFixtureName)
	targetDir := filepath.Join(outer, "target")
	if err := os.MkdirAll(targetDir, 0o700); err != nil {
		t.Fatalf("mkdir targetDir: %v", err)
	}
	junctionParent := filepath.Join(outer, "unsafe-junction")
	if out, err := exec.Command("cmd", "/c", "mklink", "/J", junctionParent, targetDir).CombinedOutput(); err != nil {
		t.Fatalf("mklink /J failed: %v (%s)", err, string(out))
	}
	unsafeTempBase := filepath.Join(junctionParent, "operation-tmp")

	stream := &fakeStream{}
	backend := &providerPrepareBackend{}
	d, err := newTestDaemon(t, Options{
		ComputerID:        "computer-1",
		ControlPlane:      fakeControlPlane{stream: stream},
		IdentityStore:     fakeStore{},
		OperationResolver: blankRoomResolver{provider: "codex", executable: "/bin/codex"},
		Executor: provider.Executor{
			NewBackend: func(string, native.Profile) (native.Runtime, error) {
				return backend, nil
			},
			TempBase: unsafeTempBase,
		},
	})
	if err != nil {
		t.Fatalf("newTestDaemon: %v", err)
	}
	d.touchParkedResident = func(string, string) bool { return false }

	cmd := providerPrepareCommand("prep-unsafe-temp")
	if err := d.handleProviderPrepare(t.Context(), stream, cmd); err != nil {
		t.Fatalf("handleProviderPrepare() error = %v", err)
	}
	receipt := waitForProviderPrepared(t, stream, "prep-unsafe-temp")
	if receipt["outcome"] != "failed" {
		t.Fatalf("provider.prepared receipt outcome = %v, want failed (receipt=%v)", receipt["outcome"], receipt)
	}
	reason, _ := receipt["reason"].(string)
	if !strings.HasPrefix(reason, "Provider preparation failed: ") {
		t.Fatalf("provider.prepared reason = %q, want fixed structured prefix", reason)
	}
	for _, forbidden := range []string{secretFixtureName, "Program Files", "x86", "unsafe-junction", "operation-tmp", `:\`} {
		if strings.Contains(reason, forbidden) {
			t.Fatalf("provider.prepared reason leaked %q: %q", forbidden, reason)
		}
		if strings.Contains(logBuf.String(), forbidden) {
			t.Fatalf("provider.prepare log leaked %q:\n%s", forbidden, logBuf.String())
		}
	}
}

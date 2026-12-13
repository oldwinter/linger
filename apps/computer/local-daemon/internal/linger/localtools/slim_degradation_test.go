package localtools

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/mcpproxy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
)

type captureSlogHandler struct {
	mu      sync.Mutex
	records []slog.Record
}

func (h *captureSlogHandler) Enabled(context.Context, slog.Level) bool { return true }

func (h *captureSlogHandler) Handle(_ context.Context, r slog.Record) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.records = append(h.records, r.Clone())
	return nil
}

func (h *captureSlogHandler) WithAttrs([]slog.Attr) slog.Handler { return h }
func (h *captureSlogHandler) WithGroup(string) slog.Handler      { return h }

func (h *captureSlogHandler) countMessage(msg string) int {
	h.mu.Lock()
	defer h.mu.Unlock()
	count := 0
	for _, r := range h.records {
		if r.Message == msg {
			count++
		}
	}
	return count
}

func TestManagerSlimWithoutBrowserToolsSkipsRegistrationAndLogsOnce(t *testing.T) {
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	m, err := New(Options{
		StateDirectory:  t.TempDir(),
		NodePath:        executable,
		PlaywrightEntry: "",
		CuaPath:         "",
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if closeErr := m.Close(); closeErr != nil {
			t.Error(closeErr)
		}
	})
	if m.HasManagedBrowserTools() {
		t.Fatal("HasManagedBrowserTools() = true on Slim options without PlaywrightEntry, want false")
	}

	handler := &captureSlogHandler{}
	prevLogger := slog.Default()
	slog.SetDefault(slog.New(handler))
	t.Cleanup(func() { slog.SetDefault(prevLogger) })

	// Prewarm must be a silent no-op when managed browser tools are absent.
	m.Prewarm(t.Context())
	if got := handler.countMessage("computer_tools.browser_tools_skipped"); got != 0 {
		t.Fatalf("Prewarm logged browser_tools_skipped %d times, want 0", got)
	}

	for _, opID := range []string{"slim-op-1", "slim-op-2"} {
		identity := mcpproxy.OperationIdentity{OperationID: opID, ExecutionLeaseID: "lease-" + opID}
		set, err := mcpproxy.Open(t.Context(), nil, identity)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = set.Close() })
		spec := provider.OperationSpec{AgentID: "agent-slim", WorkingDirectory: t.TempDir()}
		if err := m.Bind(t.Context(), spec, identity, set); err != nil {
			t.Fatalf("Bind(%s) on Slim install failed: %v", opID, err)
		}
		if err := m.BindUI(t.Context(), spec, identity, set); err != nil {
			t.Fatalf("BindUI(%s) on Slim install failed: %v", opID, err)
		}
		if endpoints := set.ComputerEndpoints(); len(endpoints) != 0 {
			t.Fatalf("Bind(%s) registered unexpected endpoints: %+v", opID, endpoints)
		}
		if tools := set.LocalToolNames(); len(tools) != 0 {
			t.Fatalf("Bind(%s) registered unexpected local tools: %v", opID, tools)
		}
		if cfg := string(set.Config()); strings.Contains(cfg, `"browser"`) || strings.Contains(cfg, `"computer"`) {
			t.Fatalf("Bind(%s) leaked browser/computer server in MCPConfig: %s", opID, cfg)
		}
	}

	if got := handler.countMessage("computer_tools.browser_tools_skipped"); got != 1 {
		t.Fatalf("computer_tools.browser_tools_skipped logged %d times across 2 Binds, want 1", got)
	}
}

func TestManagerSlimMissingPlaywrightFileOnDiskSkipsCleanly(t *testing.T) {
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	m, err := New(Options{
		StateDirectory:  t.TempDir(),
		NodePath:        executable,
		PlaywrightEntry: filepath.Join(t.TempDir(), "removed-pack", "cli.js"),
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = m.Close() })
	if m.HasManagedBrowserTools() {
		t.Fatal("HasManagedBrowserTools() = true when PlaywrightEntry file is absent on disk")
	}

	identity := mcpproxy.OperationIdentity{OperationID: "missing-file-op", ExecutionLeaseID: "lease"}
	set, err := mcpproxy.Open(t.Context(), nil, identity)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = set.Close() })
	spec := provider.OperationSpec{AgentID: "agent-slim", WorkingDirectory: t.TempDir()}
	if err := m.Bind(t.Context(), spec, identity, set); err != nil {
		t.Fatalf("Bind with absent PlaywrightEntry file failed: %v", err)
	}
	if err := m.BindUI(t.Context(), spec, identity, set); err != nil {
		t.Fatalf("BindUI with absent PlaywrightEntry file failed: %v", err)
	}
}

func TestManagerSlimCallLiveBrowserReturnsActionablePackError(t *testing.T) {
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	m, err := New(Options{
		StateDirectory:  t.TempDir(),
		NodePath:        executable,
		PlaywrightEntry: "",
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = m.Close() })

	_, err = m.CallLiveBrowser(t.Context(), "tenant-1", "owner-1", "agent-1", "live-1", "browser_snapshot", json.RawMessage(`{}`))
	if !errors.Is(err, ErrManagedBrowserToolsNotInstalled) {
		t.Fatalf("CallLiveBrowser err = %v, want ErrManagedBrowserToolsNotInstalled", err)
	}
	if got := BrowserCallNotRun(err); got != "browser_pack_not_installed" {
		t.Fatalf("BrowserCallNotRun(err) = %q, want browser_pack_not_installed", got)
	}
	if !strings.Contains(err.Error(), "Settings > Optional Capability Packs") {
		t.Fatalf("error %q missing Settings > Optional Capability Packs guidance", err.Error())
	}
}

func TestManagerSlimVerifyUserChromeReturnsActionableBrowserUnavailableError(t *testing.T) {
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	m, err := New(Options{
		StateDirectory:  t.TempDir(),
		NodePath:        executable,
		PlaywrightEntry: "",
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = m.Close() })

	err = m.verifyUserChrome(t.Context(), &browserConnection{
		TenantID:      "tenant-1",
		OwnerActorID:  "owner-1",
		ExtensionKind: browserExtensionLinger,
		Profile:       "Default",
	})
	var typed *BrowserCommandError
	if !errors.As(err, &typed) {
		t.Fatalf("verifyUserChrome err = %T (%v), want *BrowserCommandError", err, err)
	}
	if typed.Code != "BROWSER_UNAVAILABLE" || typed.Retryable {
		t.Fatalf("BrowserCommandError = %+v, want non-retryable BROWSER_UNAVAILABLE", typed)
	}
	if !strings.Contains(typed.Message, "Settings > Optional Capability Packs") {
		t.Fatalf("message %q missing Settings > Optional Capability Packs guidance", typed.Message)
	}
}

func TestManagerSlimBindUIRejectsUnboundPlaywrightDirectly(t *testing.T) {
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	m, err := New(Options{
		StateDirectory:  t.TempDir(),
		NodePath:        executable,
		PlaywrightEntry: "",
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = m.Close() })

	identity := mcpproxy.OperationIdentity{OperationID: "direct-bindui", ExecutionLeaseID: "lease"}
	set, err := mcpproxy.Open(t.Context(), nil, identity)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = set.Close() })
	if err := set.AddLocal(mcpproxy.LocalBinding{
		Name:      "computer",
		URL:       "http://127.0.0.1:1/mcp/fake",
		ToolNames: []string{"click"},
		WaitReady: func(context.Context) error { return nil },
		Close:     func() error { return nil },
	}); err != nil {
		t.Fatal(err)
	}
	err = m.BindUI(t.Context(), provider.OperationSpec{AgentID: "agent-slim", WorkingDirectory: t.TempDir()}, identity, set)
	if !errors.Is(err, ErrManagedBrowserToolsNotInstalled) {
		t.Fatalf("BindUI err = %v, want ErrManagedBrowserToolsNotInstalled", err)
	}
}

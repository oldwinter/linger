package provider

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
)

func TestAntigravityProbeOutcomeAirgapBlockedUsesContractValidDiagnosticCode(t *testing.T) {
	airgapErr := airgap.NewCloudModelBlockedError(
		"Air-Gapped Mode is active: Antigravity cloud probe is blocked.",
	)

	for _, skipCatalog := range []bool{false, true} {
		outcome := antigravityProbeOutcome(
			context.Background(),
			time.Now(),
			native.AntigravityProbe{Stage: "prepare"},
			airgapErr,
			skipCatalog,
		)
		if outcome.Status != "error" {
			t.Fatalf("skipCatalog=%v: Status = %q, want %q", skipCatalog, outcome.Status, "error")
		}
		if outcome.Code != RuntimeErrorCodeDiagnosticFailed {
			t.Fatalf("skipCatalog=%v: Code = %q, want %q", skipCatalog, outcome.Code, RuntimeErrorCodeDiagnosticFailed)
		}
		if !isRuntimeDiagnosticErrorCode(outcome.Code) {
			t.Fatalf("skipCatalog=%v: isRuntimeDiagnosticErrorCode(%q) = false, want true", skipCatalog, outcome.Code)
		}
		if strings.TrimSpace(outcome.Message) == "" || !strings.Contains(outcome.Message, "Air-Gapped Mode") {
			t.Fatalf("skipCatalog=%v: Message = %q, want non-empty airgap message", skipCatalog, outcome.Message)
		}
	}

	// Verify the end-to-end probeAntigravityAuthentication path under active
	// Air-Gapped Mode also emits RUNTIME_DIAGNOSTIC_FAILED without spawning agy.
	prevAirgap := airgap.Enabled()
	if _, err := airgap.SetEnabled(true, "test-antigravity-probe-outcome-airgap", false); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_, _ = airgap.SetEnabled(prevAirgap, "test-antigravity-probe-outcome-airgap-restore", false)
	})

	root := t.TempDir()
	home := filepath.Join(root, "home")
	if err := os.MkdirAll(home, 0o700); err != nil {
		t.Fatal(err)
	}
	outcome := probeAntigravityAuthentication(
		context.Background(),
		filepath.Join(root, "nonexistent-agy"),
		map[string]string{"HOME": home, "PATH": os.Getenv("PATH")},
		5*time.Second,
		probeOptions{tempBase: filepath.Join(root, "tmp")},
	)
	if outcome.Status != "error" || outcome.Code != RuntimeErrorCodeDiagnosticFailed || !isRuntimeDiagnosticErrorCode(outcome.Code) {
		t.Fatalf("probeAntigravityAuthentication under airgap = %+v, want error + %s", outcome, RuntimeErrorCodeDiagnosticFailed)
	}
	if !strings.Contains(outcome.Message, "Air-Gapped Mode") {
		t.Fatalf("probeAntigravityAuthentication under airgap Message = %q, want airgap detail", outcome.Message)
	}
}

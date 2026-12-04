package computercli

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/botimport"
)

func TestBotImportCLIFlowRequiresConfirmAndRedactsSecrets(t *testing.T) {
	home := t.TempDir()
	botDir := filepath.Join(home, ".orca", "bots", "release-helper")
	if err := os.MkdirAll(botDir, 0o755); err != nil {
		t.Fatal(err)
	}
	fakeGitHubToken := "ghp" + "_1234567890abcdefghij1234567890"
	if err := os.WriteFile(filepath.Join(botDir, "SOUL.md"), []byte("Release safely. Never leak "+fakeGitHubToken+".\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(botDir, ".env"), []byte("SECRET_KEY=topsecret\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	var stdout, stderr bytes.Buffer
	d := deps{
		homeDirectory: home,
		goos:          "darwin",
		stdout:        &stdout,
		stderr:        &stderr,
		environment:   map[string]string{},
	}

	code := Run(context.Background(), []string{"bot-import", "preview", "--source", "orca", "--json"}, d)
	if code != 0 {
		t.Fatalf("preview exit=%d stderr=%s", code, stderr.String())
	}
	var preview botimport.ImportPreview
	if err := json.Unmarshal(stdout.Bytes(), &preview); err != nil {
		t.Fatalf("unmarshal preview: %v (%s)", err, stdout.String())
	}
	if len(preview.Candidates) != 1 || preview.Candidates[0].TotalRedactions != 1 {
		t.Fatalf("preview = %+v", preview)
	}

	// Applying without --confirm must fail closed.
	stdout.Reset()
	stderr.Reset()
	code = Run(context.Background(), []string{"bot-import", "apply", "--candidate", preview.Candidates[0].ID}, d)
	if code == 0 || !strings.Contains(stderr.String(), "--confirm") {
		t.Fatalf("expected apply without --confirm to fail, exit=%d stderr=%s", code, stderr.String())
	}

	// Applying with --confirm succeeds and emits redacted payload.
	stdout.Reset()
	stderr.Reset()
	code = Run(context.Background(), []string{"bot-import", "apply", "--candidate", preview.Candidates[0].ID, "--confirm", "--json"}, d)
	if code != 0 {
		t.Fatalf("apply with --confirm exit=%d stderr=%s", code, stderr.String())
	}
	var applied botimport.ApplyResult
	if err := json.Unmarshal(stdout.Bytes(), &applied); err != nil {
		t.Fatalf("unmarshal applied: %v", err)
	}
	if strings.Contains(applied.Instructions, fakeGitHubToken[:14]) || !strings.Contains(applied.Instructions, "[REDACTED:github_token]") {
		t.Fatalf("unexpected instructions: %q", applied.Instructions)
	}
}

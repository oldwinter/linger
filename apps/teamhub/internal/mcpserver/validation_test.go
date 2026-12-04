package mcpserver

import (
	"bytes"
	"encoding/base64"
	"errors"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
)

func TestValidateExternalURLBlocksSSRFAndPlainHTTP(t *testing.T) {
	blocked := []string{
		"",
		"http://mcp.example.com/v1",
		"https://localhost/mcp",
		"https://api.localhost/mcp",
		"https://printer.local/mcp",
		"https://metadata.google.internal/computeMetadata/v1",
		"https://127.0.0.1/mcp",
		"https://169.254.169.254/latest/meta-data/",
		"https://10.0.0.1/mcp",
		"https://172.16.5.2/mcp",
		"https://192.168.0.10/mcp",
		"https://100.64.0.5/mcp",
		"https://[::1]/mcp",
		"https://[fc00::1]/mcp",
		"https://[fe80::1]/mcp",
		"https://user:pass@mcp.example.com/mcp",
		"https://mcp.example.com/mcp#frag",
	}
	for _, raw := range blocked {
		if _, err := ValidateExternalURL(raw); !errors.Is(err, ErrInvalid) {
			t.Errorf("ValidateExternalURL(%q) err=%v, want ErrInvalid", raw, err)
		}
	}

	got, err := ValidateExternalURL("https://mcp.sentry.dev/mcp")
	if err != nil || got != "https://mcp.sentry.dev/mcp" {
		t.Fatalf("valid HTTPS URL failed: got=%q err=%v", got, err)
	}
}

func TestValidateHeadersMasksSecretsAndRejectsForbiddenHeaders(t *testing.T) {
	const realBearer = "Bearer sk-live-secret-token-abcdef1234"
	cleaned, previews, err := ValidateHeaders(map[string]string{
		"Authorization": realBearer,
		"X-Short":       "tiny",
	})
	if err != nil {
		t.Fatal(err)
	}
	if cleaned["Authorization"] != realBearer {
		t.Fatalf("cleaned Authorization=%q", cleaned["Authorization"])
	}
	if len(previews) != 2 {
		t.Fatalf("previews=%+v, want 2", previews)
	}
	for _, p := range previews {
		if strings.Contains(p.MaskedPreview, "sk-live-secret") || strings.Contains(p.MaskedPreview, "tiny") {
			t.Fatalf("masked preview leaked secret: %+v", p)
		}
	}
	if previews[0].Key != "Authorization" || previews[0].MaskedPreview != "Bearer ****1234" {
		t.Fatalf("unexpected Authorization preview: %+v", previews[0])
	}
	if previews[1].Key != "X-Short" || previews[1].MaskedPreview != "****" {
		t.Fatalf("unexpected short secret preview: %+v", previews[1])
	}

	for _, badHeader := range []string{"Host", "X-Forwarded-For", "X-Linger-Operation-Id", "Transfer-Encoding"} {
		if _, _, err := ValidateHeaders(map[string]string{badHeader: "val"}); !errors.Is(err, ErrInvalid) {
			t.Errorf("header %q should be rejected, got err=%v", badHeader, err)
		}
	}
}

func TestValidateStdioCommandAndEnv(t *testing.T) {
	cmd, args, err := ValidateStdioCommand("npx", []string{"-y", "@modelcontextprotocol/server-github"})
	if err != nil || cmd != "npx" || len(args) != 2 {
		t.Fatalf("valid npx failed: cmd=%q args=%v err=%v", cmd, args, err)
	}

	badCommands := []struct {
		cmd  string
		args []string
	}{
		{"bash", []string{"-c", "whoami"}},
		{"/usr/bin/node", []string{"index.js"}},
		{"node", []string{"-e", "require('child_process')"}},
		{"python3", []string{"-c", "import os"}},
		{"docker", []string{"run", "--privileged", "alpine"}},
		{"docker", []string{"run", "-v", "/:/host", "alpine"}},
	}
	for _, tc := range badCommands {
		if _, _, err := ValidateStdioCommand(tc.cmd, tc.args); !errors.Is(err, ErrInvalid) {
			t.Errorf("ValidateStdioCommand(%q, %v) err=%v, want ErrInvalid", tc.cmd, tc.args, err)
		}
	}

	if _, _, err := ValidateStdioEnv(map[string]string{"LD_PRELOAD": "/tmp/evil.so"}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("LD_PRELOAD should be rejected: %v", err)
	}
	if _, _, err := ValidateStdioEnv(map[string]string{"TEAMHUB_TOKEN": "leak"}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("TEAMHUB_TOKEN should be rejected: %v", err)
	}
}

func TestSealAndOpenStringMapRoundTrip(t *testing.T) {
	box, err := secretbox.New(base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{7}, 32)))
	if err != nil {
		t.Fatal(err)
	}
	svc := New(nil, box, nil, nil)
	secretHeaders := map[string]string{"Authorization": "Bearer super-secret-9999"}
	sealed, err := svc.sealStringMap(secretHeaders)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(sealed, []byte("super-secret-9999")) {
		t.Fatal("sealed ciphertext contains plaintext secret")
	}
	opened, err := svc.openStringMap(sealed)
	if err != nil {
		t.Fatal(err)
	}
	if opened["Authorization"] != "Bearer super-secret-9999" {
		t.Fatalf("opened=%v", opened)
	}
}

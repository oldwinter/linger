package main

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestCLIKeygenAndRedeemCreate(t *testing.T) {
	t.Parallel()
	var keyOut bytes.Buffer
	if err := run([]string{"keygen", "--purpose", "all", "--kid", "k1-test"}, &keyOut, &bytes.Buffer{}); err != nil {
		t.Fatalf("keygen failed: %v", err)
	}
	var keyPayload struct {
		Entitlement struct {
			Kid       string `json:"kid"`
			PublicKey string `json:"public_key"`
		} `json:"entitlement"`
		Relay struct {
			StaticPublicKey string `json:"static_public_key"`
		} `json:"relay"`
	}
	if err := json.Unmarshal(keyOut.Bytes(), &keyPayload); err != nil {
		t.Fatalf("unmarshal keygen output: %v", err)
	}
	if keyPayload.Entitlement.Kid != "k1-test" || keyPayload.Entitlement.PublicKey == "" || keyPayload.Relay.StaticPublicKey == "" {
		t.Fatalf("unexpected keygen payload: %+v", keyPayload)
	}

	dbPath := filepath.Join(t.TempDir(), "cli.db")
	var redeemOut bytes.Buffer
	if err := run([]string{
		"redeem-create",
		"--database-url", "sqlite://" + dbPath,
		"--plan", "companion_pro",
		"--days", "90",
		"--count", "3",
		"--prefix", "TEST",
	}, &redeemOut, &bytes.Buffer{}); err != nil {
		t.Fatalf("redeem-create failed: %v", err)
	}
	var redeemPayload struct {
		Plan  string   `json:"plan"`
		Count int      `json:"count"`
		Codes []string `json:"codes"`
	}
	if err := json.Unmarshal(redeemOut.Bytes(), &redeemPayload); err != nil {
		t.Fatalf("unmarshal redeem-create output: %v", err)
	}
	if redeemPayload.Plan != "companion_pro" || redeemPayload.Count != 3 || len(redeemPayload.Codes) != 3 {
		t.Fatalf("unexpected redeem-create output: %+v", redeemPayload)
	}
}

func TestDockerfileCMDAllowsEnvOverride(t *testing.T) {
	t.Parallel()
	raw, err := os.ReadFile(filepath.Join("..", "..", "Dockerfile"))
	if err != nil {
		t.Fatalf("read Dockerfile: %v", err)
	}
	content := string(raw)
	if !strings.Contains(content, `CMD ["serve"]`) {
		t.Fatalf("Dockerfile must use CMD [\"serve\"] so COMPANION_MODE and listen/data-dir ENV vars are not overwritten:\n%s", content)
	}
	for _, flag := range []string{"--mode", "--listen", "--data-dir"} {
		for _, line := range strings.Split(content, "\n") {
			if strings.HasPrefix(strings.TrimSpace(line), "CMD ") && strings.Contains(line, flag) {
				t.Fatalf("Dockerfile CMD must not hardcode %s (silently overrides ENV): %s", flag, line)
			}
		}
	}
}

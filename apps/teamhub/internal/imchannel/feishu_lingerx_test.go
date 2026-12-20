package imchannel

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestFeishuProviderNormalizesCredentialsAndRegions(t *testing.T) {
	provider, ok := LookupProvider("feishu")
	if !ok || provider.DisplayName != "Feishu / Lark" || provider.AirgapTargetHost != "open.feishu.cn" {
		t.Fatalf("unexpected Feishu descriptor: %+v, %v", provider, ok)
	}
	credentials, err := provider.NormalizeCredentials(map[string]any{
		"app_id":     "  cli_mock  ",
		"app_secret": "  secret-value  ",
	})
	if err != nil || credentials["app_id"] != "cli_mock" || credentials["app_secret"] != "secret-value" {
		t.Fatalf("normalized credentials = %#v, %v", credentials, err)
	}
	for _, bad := range []map[string]any{
		{"app_id": "", "app_secret": "secret"},
		{"app_id": "cli_mock", "app_secret": strings.Repeat("x", feishuAppSecretMaxLen+1)},
		{"app_id": "cli\nmock", "app_secret": "secret"},
	} {
		if _, err := provider.NormalizeCredentials(bad); err == nil {
			t.Fatalf("expected invalid credentials to fail: %#v", bad)
		}
	}
	config, err := provider.NormalizeConfig(map[string]any{"region": " LARK ", "display_label": "  My bot  "})
	if err != nil || config["region"] != "lark" || config["display_label"] != "My bot" {
		t.Fatalf("normalized config = %#v, %v", config, err)
	}
	if _, err := provider.NormalizeConfig(map[string]any{"region": "https://evil.example"}); err == nil {
		t.Fatal("expected arbitrary region URL to be rejected")
	}
}

func TestFeishuPublicBindingEchoesRegionWithoutCredentials(t *testing.T) {
	row := store.ImChannelBinding{
		ID:            "imc_mock",
		Provider:      "feishu",
		Enabled:       true,
		ConfigJson:    []byte(`{"region":"lark","display_label":"Mock Lark"}`),
		RuntimeStatus: "connected",
		CreatedAt:     pgtype.Timestamptz{Time: time.Unix(1, 0), Valid: true},
		UpdatedAt:     pgtype.Timestamptz{Time: time.Unix(2, 0), Valid: true},
	}
	binding := bindingFromRowAt(row, time.Unix(3, 0))
	if binding.Region != "lark" {
		t.Fatalf("region = %q, want lark", binding.Region)
	}
	if strings.Contains(string(mustJSON(t, binding)), "secret-value") {
		t.Fatal("public binding unexpectedly contains a credential")
	}
}

func mustJSON(t *testing.T, value any) []byte {
	t.Helper()
	encoded, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	return encoded
}

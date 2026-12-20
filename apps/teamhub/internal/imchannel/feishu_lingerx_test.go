package imchannel

import (
	"strings"
	"testing"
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

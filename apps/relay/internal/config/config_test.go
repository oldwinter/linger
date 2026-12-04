package config

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/base64"
	"encoding/pem"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func clearRelayEnv(t *testing.T) {
	t.Helper()
	for _, name := range []string{
		"RELAY_HTTP_ADDRESS",
		"RELAY_TRUSTED_PROXIES",
		"RELAY_PUSH_SEAL_KEY",
		"RELAY_PUSH_EXPO_ACCESS_TOKEN",
		"RELAY_PUSH_EXPO_URL",
		"RELAY_APNS_KEY_ID",
		"RELAY_APNS_TEAM_ID",
		"RELAY_APNS_BUNDLE_ID",
		"RELAY_APNS_PRIVATE_KEY_PEM",
		"RELAY_APNS_PRIVATE_KEY_FILE",
		"RELAY_APNS_SANDBOX",
		"RELAY_FCM_PROJECT_ID",
		"RELAY_FCM_CLIENT_EMAIL",
		"RELAY_FCM_PRIVATE_KEY_PEM",
		"RELAY_FCM_PRIVATE_KEY_FILE",
		"RELAY_CONNECTOR_INGRESS_SECRET",
	} {
		t.Setenv(name, "")
	}
}

func testSealKeyBase64() string {
	return base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{5}, 32))
}

func testECPEM(t *testing.T) []byte {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	der, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	return pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der})
}

func testRSAPEM(t *testing.T) []byte {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	der, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	return pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der})
}

func TestLoadPushBackendsMatrix(t *testing.T) {
	ecPEM := testECPEM(t)
	rsaPEM := testRSAPEM(t)

	t.Run("push_disabled_by_default", func(t *testing.T) {
		clearRelayEnv(t)
		cfg, err := Load()
		if err != nil {
			t.Fatalf("Load: %v", err)
		}
		if cfg.PushSealKey != nil || cfg.PushAPNs != nil || cfg.PushFCM != nil {
			t.Fatalf("expected push disabled, got %+v", cfg)
		}
	})

	t.Run("expo_only_backward_compatible", func(t *testing.T) {
		clearRelayEnv(t)
		t.Setenv("RELAY_PUSH_SEAL_KEY", testSealKeyBase64())
		t.Setenv("RELAY_PUSH_EXPO_ACCESS_TOKEN", "expo-token")
		t.Setenv("RELAY_APNS_SANDBOX", "false")
		cfg, err := Load()
		if err != nil {
			t.Fatalf("Load: %v", err)
		}
		if cfg.PushExpoAccessToken != "expo-token" || cfg.PushAPNs != nil || cfg.PushFCM != nil {
			t.Fatalf("unexpected config: %+v", cfg)
		}
	})

	t.Run("apns_only_from_file_without_expo", func(t *testing.T) {
		clearRelayEnv(t)
		keyPath := filepath.Join(t.TempDir(), "AuthKey.p8")
		if err := os.WriteFile(keyPath, ecPEM, 0o600); err != nil {
			t.Fatal(err)
		}
		t.Setenv("RELAY_PUSH_SEAL_KEY", testSealKeyBase64())
		t.Setenv("RELAY_APNS_KEY_ID", "ABC123DEF4")
		t.Setenv("RELAY_APNS_TEAM_ID", "TEAM123456")
		t.Setenv("RELAY_APNS_BUNDLE_ID", "com.example.linger")
		t.Setenv("RELAY_APNS_PRIVATE_KEY_FILE", keyPath)
		t.Setenv("RELAY_APNS_SANDBOX", "true")

		cfg, err := Load()
		if err != nil {
			t.Fatalf("Load: %v", err)
		}
		if cfg.PushExpoAccessToken != "" || cfg.PushFCM != nil || cfg.PushAPNs == nil {
			t.Fatalf("expected APNs-only config, got %+v", cfg)
		}
		if !cfg.PushAPNs.Sandbox || cfg.PushAPNs.KeyID != "ABC123DEF4" || !bytes.Equal(cfg.PushAPNs.PrivateKeyPEM, ecPEM) {
			t.Fatalf("unexpected APNs config: %+v", cfg.PushAPNs)
		}
	})

	t.Run("fcm_only_from_escaped_pem_without_expo", func(t *testing.T) {
		clearRelayEnv(t)
		escaped := strings.ReplaceAll(strings.TrimSpace(string(rsaPEM)), "\n", `\n`)
		t.Setenv("RELAY_PUSH_SEAL_KEY", testSealKeyBase64())
		t.Setenv("RELAY_FCM_PROJECT_ID", "linger-selfhost")
		t.Setenv("RELAY_FCM_CLIENT_EMAIL", "svc@linger-selfhost.iam.gserviceaccount.com")
		t.Setenv("RELAY_FCM_PRIVATE_KEY_PEM", escaped)

		cfg, err := Load()
		if err != nil {
			t.Fatalf("Load: %v", err)
		}
		if cfg.PushExpoAccessToken != "" || cfg.PushAPNs != nil || cfg.PushFCM == nil {
			t.Fatalf("expected FCM-only config, got %+v", cfg)
		}
		if cfg.PushFCM.ProjectID != "linger-selfhost" || !strings.Contains(string(cfg.PushFCM.PrivateKeyPEM), "\n") {
			t.Fatalf("expected normalized multiline PEM for FCM")
		}
	})

	t.Run("all_three_backends_together", func(t *testing.T) {
		clearRelayEnv(t)
		t.Setenv("RELAY_PUSH_SEAL_KEY", testSealKeyBase64())
		t.Setenv("RELAY_PUSH_EXPO_ACCESS_TOKEN", "expo-token")
		t.Setenv("RELAY_APNS_KEY_ID", "K1")
		t.Setenv("RELAY_APNS_TEAM_ID", "T1")
		t.Setenv("RELAY_APNS_BUNDLE_ID", "com.example.linger")
		t.Setenv("RELAY_APNS_PRIVATE_KEY_PEM", string(ecPEM))
		t.Setenv("RELAY_FCM_PROJECT_ID", "linger-proj")
		t.Setenv("RELAY_FCM_CLIENT_EMAIL", "svc@linger-proj.iam.gserviceaccount.com")
		t.Setenv("RELAY_FCM_PRIVATE_KEY_PEM", string(rsaPEM))

		cfg, err := Load()
		if err != nil {
			t.Fatalf("Load: %v", err)
		}
		if cfg.PushExpoAccessToken == "" || cfg.PushAPNs == nil || cfg.PushFCM == nil {
			t.Fatal("expected all three push backends configured")
		}
	})
}

func TestLoadValidationErrors(t *testing.T) {
	ecPEM := testECPEM(t)
	rsaPEM := testRSAPEM(t)

	cases := []struct {
		name string
		env  map[string]string
	}{
		{
			name: "seal_key_without_any_backend",
			env:  map[string]string{"RELAY_PUSH_SEAL_KEY": testSealKeyBase64()},
		},
		{
			name: "apns_missing_team_id",
			env: map[string]string{
				"RELAY_PUSH_SEAL_KEY":        testSealKeyBase64(),
				"RELAY_APNS_KEY_ID":          "K1",
				"RELAY_APNS_BUNDLE_ID":       "com.example.linger",
				"RELAY_APNS_PRIVATE_KEY_PEM": string(ecPEM),
			},
		},
		{
			name: "apns_both_pem_and_file",
			env: map[string]string{
				"RELAY_PUSH_SEAL_KEY":         testSealKeyBase64(),
				"RELAY_APNS_KEY_ID":           "K1",
				"RELAY_APNS_TEAM_ID":          "T1",
				"RELAY_APNS_BUNDLE_ID":        "com.example.linger",
				"RELAY_APNS_PRIVATE_KEY_PEM":  string(ecPEM),
				"RELAY_APNS_PRIVATE_KEY_FILE": "/tmp/does-not-matter.p8",
			},
		},
		{
			name: "apns_invalid_sandbox_bool",
			env: map[string]string{
				"RELAY_PUSH_SEAL_KEY":          testSealKeyBase64(),
				"RELAY_PUSH_EXPO_ACCESS_TOKEN": "expo-token",
				"RELAY_APNS_SANDBOX":           "not-a-bool",
			},
		},
		{
			name: "fcm_missing_client_email",
			env: map[string]string{
				"RELAY_PUSH_SEAL_KEY":       testSealKeyBase64(),
				"RELAY_FCM_PROJECT_ID":      "linger-proj",
				"RELAY_FCM_PRIVATE_KEY_PEM": string(rsaPEM),
			},
		},
		{
			name: "fcm_both_pem_and_file",
			env: map[string]string{
				"RELAY_PUSH_SEAL_KEY":        testSealKeyBase64(),
				"RELAY_FCM_PROJECT_ID":       "linger-proj",
				"RELAY_FCM_CLIENT_EMAIL":     "svc@linger-proj.iam.gserviceaccount.com",
				"RELAY_FCM_PRIVATE_KEY_PEM":  string(rsaPEM),
				"RELAY_FCM_PRIVATE_KEY_FILE": "/tmp/does-not-matter.pem",
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			clearRelayEnv(t)
			for k, v := range tc.env {
				t.Setenv(k, v)
			}
			if _, err := Load(); err == nil {
				t.Fatalf("expected error for %s, got nil", tc.name)
			}
		})
	}
}

package config

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/pem"
	"math/big"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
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
		"RELAY_TLS_CERT_FILE",
		"RELAY_TLS_KEY_FILE",
		"RELAY_IDENTITY_KEY_FILE",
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

func testSelfSignedCertPair(t *testing.T) (certPath, keyPath string) {
	t.Helper()
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1),
		Subject:      pkix.Name{CommonName: "127.0.0.1"},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(24 * time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		IPAddresses:  []net.IP{net.ParseIP("127.0.0.1")},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &priv.PublicKey, priv)
	if err != nil {
		t.Fatal(err)
	}
	keyDER, err := x509.MarshalPKCS8PrivateKey(priv)
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	certPath = filepath.Join(dir, "tls.crt")
	keyPath = filepath.Join(dir, "tls.key")
	if err := os.WriteFile(certPath, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(keyPath, pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: keyDER}), 0o600); err != nil {
		t.Fatal(err)
	}
	return certPath, keyPath
}

func TestLoadTLSAndIdentityKeyConfig(t *testing.T) {
	certPath, keyPath := testSelfSignedCertPair(t)
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	idDER, err := x509.MarshalPKCS8PrivateKey(priv)
	if err != nil {
		t.Fatal(err)
	}
	idPEM := pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: idDER})

	t.Run("valid_tls_and_pkcs8_identity_key", func(t *testing.T) {
		clearRelayEnv(t)
		idPath := filepath.Join(t.TempDir(), "identity.key")
		if err := os.WriteFile(idPath, idPEM, 0o600); err != nil {
			t.Fatal(err)
		}
		t.Setenv("RELAY_TLS_CERT_FILE", certPath)
		t.Setenv("RELAY_TLS_KEY_FILE", keyPath)
		t.Setenv("RELAY_IDENTITY_KEY_FILE", idPath)

		cfg, err := Load()
		if err != nil {
			t.Fatalf("Load: %v", err)
		}
		if !cfg.TLSEnabled() || cfg.TLSCertFile != certPath || cfg.TLSKeyFile != keyPath {
			t.Fatalf("expected TLS enabled, got %+v", cfg)
		}
		gotPub, ok := cfg.IdentityPrivateKey.Public().(ed25519.PublicKey)
		if !ok || !bytes.Equal(gotPub, pub) {
			t.Fatalf("loaded identity public key mismatch")
		}
	})

	t.Run("valid_raw_base64url_seed_with_0400", func(t *testing.T) {
		clearRelayEnv(t)
		idPath := filepath.Join(t.TempDir(), "identity-seed.key")
		seedB64 := base64.RawURLEncoding.EncodeToString(priv.Seed())
		if err := os.WriteFile(idPath, []byte(seedB64+"\n"), 0o400); err != nil {
			t.Fatal(err)
		}
		t.Setenv("RELAY_IDENTITY_KEY_FILE", idPath)

		cfg, err := Load()
		if err != nil {
			t.Fatalf("Load: %v", err)
		}
		if !bytes.Equal(cfg.IdentityPrivateKey, priv) {
			t.Fatal("loaded identity key from seed does not match original key")
		}
	})

	t.Run("rejects_half_configured_tls", func(t *testing.T) {
		clearRelayEnv(t)
		t.Setenv("RELAY_TLS_CERT_FILE", certPath)
		if _, err := Load(); err == nil {
			t.Fatal("expected error when only RELAY_TLS_CERT_FILE is set")
		}
		clearRelayEnv(t)
		t.Setenv("RELAY_TLS_KEY_FILE", keyPath)
		if _, err := Load(); err == nil {
			t.Fatal("expected error when only RELAY_TLS_KEY_FILE is set")
		}
	})

	t.Run("rejects_world_readable_identity_key", func(t *testing.T) {
		clearRelayEnv(t)
		idPath := filepath.Join(t.TempDir(), "insecure.key")
		if err := os.WriteFile(idPath, idPEM, 0o644); err != nil {
			t.Fatal(err)
		}
		// Ensure umask did not strip 0644 down to 0600.
		if err := os.Chmod(idPath, 0o644); err != nil {
			t.Fatal(err)
		}
		t.Setenv("RELAY_IDENTITY_KEY_FILE", idPath)
		if _, err := Load(); err == nil || !strings.Contains(err.Error(), "insecure permissions") {
			t.Fatalf("expected insecure permissions error, got %v", err)
		}
	})

	t.Run("rejects_non_ed25519_identity_key", func(t *testing.T) {
		clearRelayEnv(t)
		idPath := filepath.Join(t.TempDir(), "ec.key")
		if err := os.WriteFile(idPath, testECPEM(t), 0o600); err != nil {
			t.Fatal(err)
		}
		t.Setenv("RELAY_IDENTITY_KEY_FILE", idPath)
		if _, err := Load(); err == nil || !strings.Contains(err.Error(), "Ed25519") {
			t.Fatalf("expected non-Ed25519 rejection, got %v", err)
		}
	})
}

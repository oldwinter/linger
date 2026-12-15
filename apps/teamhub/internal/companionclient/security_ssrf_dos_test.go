package companionclient

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"

	"github.com/simplexai-labs/linger/secguard-go/netaddr"
)

func TestCompanionEndpointRejectsSSRFAndPrivateHostsByDefault(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	svc := NewService(NewMemoryRepository(), testBox(t), Options{})

	blocked := []string{
		"http://169.254.169.254",
		"http://169.254.169.254/latest/meta-data",
		"http://127.0.0.1:8080",
		"http://localhost:8080",
		"http://[::1]:8080",
		"http://10.0.0.1",
		"http://192.168.1.1",
		"http://100.100.100.200",
		"http://metadata.google.internal",
		"http://0x7f000001",
		"http://2130706433",
	}
	for _, endpoint := range blocked {
		if _, err := svc.UpdateConfig(ctx, "ten_1", "acct_1", UpdateConfigInput{
			EndpointURL: strPtr(endpoint),
			Mode:        strPtr(ModeSelfHosted),
		}); !errors.Is(err, ErrInvalidConfig) {
			t.Errorf("UpdateConfig(%q) err=%v, want ErrInvalidConfig", endpoint, err)
		}
	}
}

func TestCloudClientBlocksLoopbackDialAnd307RedirectSSRF(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	var victimHits atomic.Int32
	victim := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		victimHits.Add(1)
		_ = json.NewEncoder(w).Encode(CloudAuthResponse{Token: "leaked", UserID: "victim"})
	}))
	defer victim.Close()

	// 1. Default NewCloudClient enforces PolicyPublicOnly and refuses to dial loopback.
	publicClient := NewCloudClient(nil, nil, nil)
	if _, err := publicClient.Auth(ctx, victim.URL, "login", CloudAuthRequest{
		Email: "bob@example.com", Password: "password1234",
	}); err == nil {
		t.Fatal("default NewCloudClient dialed loopback victim server, want error")
	}
	if victimHits.Load() != 0 {
		t.Fatalf("victim server received %d hits from default public-only CloudClient, want 0", victimHits.Load())
	}

	// 2. Even under PolicyAllowPrivate (e.g., if a public server responds with 307),
	// CloudClient must NEVER follow 3xx redirects.
	redirector := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, victim.URL+"/redirected-imds-secret", http.StatusTemporaryRedirect)
	}))
	defer redirector.Close()

	privateClient := NewCloudClientWithPolicy(nil, nil, nil, netaddr.PolicyAllowPrivate)
	if _, err := privateClient.Auth(ctx, redirector.URL, "login", CloudAuthRequest{
		Email: "bob@example.com", Password: "password1234",
	}); !errors.Is(err, ErrCloudUpstream) {
		t.Fatalf("307 redirect Auth err=%v, want ErrCloudUpstream", err)
	}
	if victimHits.Load() != 0 {
		t.Fatalf("307 redirect followed to victim server: hits=%d, want 0", victimHits.Load())
	}
}

func TestAirGappedIsStrictlyScopedPerTenantAndAccount(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	cloud := newMockCompanionCloud(t)
	repo := NewMemoryRepository()
	svc := NewService(repo, testBox(t), Options{AllowPrivateEndpointsForTest: true})

	// Configure Alice (tenant_acme), Bob (tenant_acme), and Carol (tenant_other).
	for _, user := range []struct{ tenant, account string }{
		{"tenant_acme", "account_alice"},
		{"tenant_acme", "account_bob"},
		{"tenant_other", "account_carol"},
	} {
		if _, err := svc.UpdateConfig(ctx, user.tenant, user.account, UpdateConfigInput{
			EndpointURL: strPtr(cloud.server.URL),
			Mode:        strPtr(ModeSelfHosted),
		}); err != nil {
			t.Fatalf("configure %s/%s: %v", user.tenant, user.account, err)
		}
	}

	// Bob enables personal air_gapped=true.
	bobStatus, err := svc.UpdateConfig(ctx, "tenant_acme", "account_bob", UpdateConfigInput{
		AirGapped: boolPtr(true),
	})
	if err != nil || !bobStatus.AirGapped {
		t.Fatalf("bob air_gapped=true: status=%+v err=%v", bobStatus, err)
	}

	// Bob is blocked.
	if !svc.IsAirGapped(ctx, "tenant_acme", "account_bob") {
		t.Fatal("bob must be air-gapped")
	}
	if _, err := svc.Authenticate(ctx, "tenant_acme", "account_bob", AuthInput{
		Action: "login", Email: "bob@example.com", Password: "password1234",
	}); !errors.Is(err, ErrAirGapped) {
		t.Fatalf("bob Authenticate err=%v, want ErrAirGapped", err)
	}

	// Alice (same tenant) and Carol (other tenant) MUST NOT be air-gapped and can still authenticate.
	for _, user := range []struct{ tenant, account, email string }{
		{"tenant_acme", "account_alice", "alice@example.com"},
		{"tenant_other", "account_carol", "carol@example.com"},
	} {
		if svc.IsAirGapped(ctx, user.tenant, user.account) {
			t.Fatalf("%s/%s unexpectedly air-gapped by bob", user.tenant, user.account)
		}
		st, err := svc.Status(ctx, user.tenant, user.account)
		if err != nil || st.AirGapped {
			t.Fatalf("%s/%s Status: air_gapped=%v err=%v", user.tenant, user.account, st.AirGapped, err)
		}
		if _, err := svc.Authenticate(ctx, user.tenant, user.account, AuthInput{
			Action: "login", Email: user.email, Password: "password1234",
		}); err != nil {
			t.Fatalf("%s/%s Authenticate blocked by bob air_gapped: %v", user.tenant, user.account, err)
		}
	}

	// Global check without tenant/account stays false when only personal air_gapped is set.
	if svc.IsAirGapped(ctx, "", "") {
		t.Fatal("global IsAirGapped(\"\", \"\") must remain false for personal air_gapped")
	}
}

func TestRelayStatusAndActiveRelayNodesRejectUntrustedRelayURLs1557(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	untrustedURLs := []string{
		"ws://169.254.169.254:80",
		"wss://169.254.169.254:443",
		"ws://127.0.0.1:6379",
		"wss://127.0.0.1:8443",
		"wss://localhost:8443",
		"wss://10.0.0.5:8443",
		"wss://192.168.1.20:8443",
		"wss://[::1]:8443",
		"wss://100.100.100.200:443",
		"wss://169.254.169.254.:443",
		"ws://relay.companion.example",
		"https://relay.companion.example",
		"wss://user:pass@relay.companion.example",
	}

	for _, badURL := range untrustedURLs {
		t.Run("reject_"+badURL, func(t *testing.T) {
			var returnedURL = badURL
			cloud := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/v1/auth/login":
					_ = json.NewEncoder(w).Encode(CloudAuthResponse{Token: "tok_secret_1557", UserID: "u1"})
				case "/v1/relay/info":
					_ = json.NewEncoder(w).Encode(CloudRelayInfo{
						RelayURL:        returnedURL,
						StaticPublicKey: "pub_key_1",
					})
				default:
					http.NotFound(w, r)
				}
			}))
			defer cloud.Close()

			repo := NewMemoryRepository()
			svc := NewService(repo, testBox(t), Options{AllowPrivateEndpointsForTest: true})
			if _, err := svc.UpdateConfig(ctx, "ten_1", "acct_1", UpdateConfigInput{
				EndpointURL:  strPtr(cloud.URL),
				Mode:         strPtr(ModeSelfHosted),
				RelayEnabled: boolPtr(true),
			}); err != nil {
				t.Fatalf("UpdateConfig: %v", err)
			}
			if _, err := svc.Authenticate(ctx, "ten_1", "acct_1", AuthInput{
				Action: "login", Email: "alice@example.com", Password: "password1234",
			}); err != nil {
				t.Fatalf("Authenticate: %v", err)
			}

			if _, err := svc.RelayStatus(ctx, "ten_1", "acct_1", true); !errors.Is(err, ErrInvalidConfig) {
				t.Fatalf("RelayStatus(refresh=true) for %q err = %v, want ErrInvalidConfig", badURL, err)
			}

			// Even if a legacy DB row already persisted an untrusted URL, ActiveRelayNodes must drop it.
			st, found, err := repo.GetClientState(ctx, "ten_1", "acct_1")
			if err != nil || !found {
				t.Fatalf("GetClientState: found=%v err=%v", found, err)
			}
			if st.RelayURL != "" {
				t.Fatalf("RelayStatus persisted untrusted RelayURL %q", st.RelayURL)
			}
			st.RelayURL = badURL
			st.RelayEnabled = true
			if _, err := repo.UpsertClientState(ctx, st); err != nil {
				t.Fatalf("UpsertClientState legacy row: %v", err)
			}
			nodes, err := svc.ActiveRelayNodes(ctx)
			if err != nil {
				t.Fatalf("ActiveRelayNodes: %v", err)
			}
			if len(nodes) != 0 {
				t.Fatalf("ActiveRelayNodes returned untrusted relay URL %q: %+v", badURL, nodes)
			}
		})
	}
}

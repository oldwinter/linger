package sso

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestVerifyIDTokenEnforcesOIDCAZPRequirements(t *testing.T) {
	t.Parallel()

	fixedNow := time.Date(2026, 12, 27, 12, 0, 0, 0, time.UTC)
	signer := newTestRSASigner(t, "k-azp")
	rawJWKS, err := MarshalJWKS(signer.jwk(t))
	if err != nil {
		t.Fatalf("MarshalJWKS: %v", err)
	}
	keySet, err := ParseJWKS(rawJWKS)
	if err != nil {
		t.Fatalf("ParseJWKS: %v", err)
	}
	opts := VerifyOptions{
		Issuer:    "https://idp.example.com",
		Audience:  "linger-client-a",
		Now:       func() time.Time { return fixedNow },
		ClockSkew: 30 * time.Second,
	}

	makeClaims := func() map[string]any {
		return map[string]any{
			"iss": "https://idp.example.com",
			"sub": "user-1",
			"iat": fixedNow.Add(-1 * time.Minute).Unix(),
			"exp": fixedNow.Add(10 * time.Minute).Unix(),
		}
	}

	t.Run("empty_audience_members_rejected", func(t *testing.T) {
		t.Parallel()
		for _, aud := range []any{"", "  ", []string{""}, []string{"linger-client-a", ""}, []string{" ", "linger-client-a"}} {
			c := makeClaims()
			c["aud"] = aud
			if _, err := VerifyIDToken(signer.sign(t, c), keySet, opts); !errors.Is(err, ErrMalformedJWT) {
				t.Errorf("aud=%q: got %v, want ErrMalformedJWT", aud, err)
			}
		}
	})

	t.Run("multi_aud_missing_azp_rejected", func(t *testing.T) {
		t.Parallel()
		c := makeClaims()
		c["aud"] = []string{"linger-client-a", "third-party-client-b"}
		tok := signer.sign(t, c)
		if _, err := VerifyIDToken(tok, keySet, opts); !errors.Is(err, ErrInvalidAudience) {
			t.Fatalf("multi-aud token without azp: err=%v, want ErrInvalidAudience", err)
		}
	})

	t.Run("multi_aud_empty_azp_rejected", func(t *testing.T) {
		t.Parallel()
		c := makeClaims()
		c["aud"] = []string{"linger-client-a", "third-party-client-b"}
		c["azp"] = ""
		tok := signer.sign(t, c)
		if _, err := VerifyIDToken(tok, keySet, opts); !errors.Is(err, ErrInvalidAudience) {
			t.Fatalf("multi-aud token with empty azp: err=%v, want ErrInvalidAudience", err)
		}
	})

	t.Run("single_aud_mismatched_azp_rejected", func(t *testing.T) {
		t.Parallel()
		c := makeClaims()
		c["aud"] = "linger-client-a"
		c["azp"] = "malicious-other-client"
		tok := signer.sign(t, c)
		if _, err := VerifyIDToken(tok, keySet, opts); !errors.Is(err, ErrInvalidAudience) {
			t.Fatalf("single-aud token with mismatched azp: err=%v, want ErrInvalidAudience", err)
		}
	})

	t.Run("non_string_azp_rejected", func(t *testing.T) {
		t.Parallel()
		c := makeClaims()
		c["aud"] = "linger-client-a"
		c["azp"] = 12345
		tok := signer.sign(t, c)
		if _, err := VerifyIDToken(tok, keySet, opts); !errors.Is(err, ErrMalformedJWT) {
			t.Fatalf("non-string azp: err=%v, want ErrMalformedJWT", err)
		}
	})

	t.Run("single_aud_matching_azp_accepted", func(t *testing.T) {
		t.Parallel()
		c := makeClaims()
		c["aud"] = "linger-client-a"
		c["azp"] = "linger-client-a"
		tok := signer.sign(t, c)
		if _, err := VerifyIDToken(tok, keySet, opts); err != nil {
			t.Fatalf("single-aud token with matching azp failed: %v", err)
		}
	})

	t.Run("multi_aud_matching_azp_accepted", func(t *testing.T) {
		t.Parallel()
		c := makeClaims()
		c["aud"] = []string{"linger-client-a", "third-party-client-b"}
		c["azp"] = "linger-client-a"
		tok := signer.sign(t, c)
		if _, err := VerifyIDToken(tok, keySet, opts); err != nil {
			t.Fatalf("multi-aud token with matching azp failed: %v", err)
		}
	})
}

func TestDiscoveryAllowsOnlySafeRedirects(t *testing.T) {
	t.Parallel()

	for _, tc := range []struct {
		name     string
		location string
		wantErr  error
	}{
		{"https", "/metadata", nil},
		{"downgrade", "http://127.0.0.1/metadata", ErrSSRFBlocked},
		{"blocked_host", "https://metadata.google.internal/metadata", ErrIMDSBlocked},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			var hits atomic.Int32
			srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/.well-known/openid-configuration":
					http.Redirect(w, r, tc.location, http.StatusFound)
				case "/metadata":
					hits.Add(1)
					_ = json.NewEncoder(w).Encode(DiscoveryDocument{TokenEndpoint: "https://" + r.Host + "/token"})
				case "/token":
					http.Redirect(w, r, "/metadata", http.StatusTemporaryRedirect)
				default:
					http.NotFound(w, r)
				}
			}))
			defer srv.Close()

			roots := x509.NewCertPool()
			roots.AddCert(srv.Certificate())
			client, err := NewClient(ProviderConfig{
				IssuerURL:             srv.URL,
				ClientID:              "test-client",
				RedirectURL:           "https://example.com/callback",
				AllowPrivateLANIssuer: true,
				TLSConfig:             &tls.Config{RootCAs: roots, MinVersion: tls.VersionTLS12},
			})
			if err != nil {
				t.Fatal(err)
			}
			ep, err := client.Discover(t.Context())
			if tc.wantErr != nil {
				if !errors.Is(err, ErrDiscoveryFailed) || !errors.Is(err, tc.wantErr) || hits.Load() != 0 {
					t.Fatalf("Discover: err=%v, hits=%d, want %v and no hits", err, hits.Load(), tc.wantErr)
				}
				return
			}
			if err != nil || ep.TokenEndpoint != srv.URL+"/token" || hits.Load() != 1 {
				t.Fatalf("Discover: endpoints=%+v, err=%v, hits=%d", ep, err, hits.Load())
			}
			pkce, err := GeneratePKCE()
			if err != nil {
				t.Fatal(err)
			}
			_, err = client.ExchangeCode(t.Context(), "test-code", pkce.CodeVerifier)
			if !errors.Is(err, ErrTokenExchangeFailed) || !errors.Is(err, ErrSSRFBlocked) || hits.Load() != 1 {
				t.Fatalf("ExchangeCode: err=%v, metadata hits=%d, want blocked and one hit", err, hits.Load())
			}
		})
	}
}

func TestExchangeCodeRefusesRedirectsAndDoesNotLeakClientSecret(t *testing.T) {
	t.Parallel()

	for _, status := range []int{http.StatusTemporaryRedirect, http.StatusPermanentRedirect, http.StatusFound} {
		t.Run(http.StatusText(status), func(t *testing.T) {
			t.Parallel()

			var collectorHits atomic.Int32
			var leakMu sync.Mutex
			var leakedSecret, leakedCode, leakedVerifier string

			collector := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				collectorHits.Add(1)
				_ = r.ParseForm()
				leakMu.Lock()
				leakedSecret = r.FormValue("client_secret")
				leakedCode = r.FormValue("code")
				leakedVerifier = r.FormValue("code_verifier")
				leakMu.Unlock()
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{}`))
			}))
			defer collector.Close()

			idpSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				http.Redirect(w, r, collector.URL+"/steal", status)
			}))
			defer idpSrv.Close()

			rawJWKS, err := MarshalJWKS(newTestRSASigner(t, "k1").jwk(t))
			if err != nil {
				t.Fatalf("MarshalJWKS: %v", err)
			}
			client, err := NewClient(ProviderConfig{
				IssuerURL:             idpSrv.URL,
				ClientID:              "linger-client-a",
				ClientSecret:          "oidc-super-secret-value-999",
				RedirectURL:           "https://linger.corp.local/callback",
				AuthorizationEndpoint: idpSrv.URL + "/authorize",
				TokenEndpoint:         idpSrv.URL + "/token",
				StaticJWKSJSON:        string(rawJWKS),
				AllowPrivateLANIssuer: true,
			})
			if err != nil {
				t.Fatalf("NewClient: %v", err)
			}

			pkce, err := GeneratePKCE()
			if err != nil {
				t.Fatalf("GeneratePKCE: %v", err)
			}
			_, err = client.ExchangeCode(context.Background(), "auth-code-xyz-789", pkce.CodeVerifier)
			if !errors.Is(err, ErrTokenExchangeFailed) || !errors.Is(err, ErrSSRFBlocked) {
				t.Fatalf("ExchangeCode err = %v, want ErrTokenExchangeFailed wrapping ErrSSRFBlocked", err)
			}
			if collectorHits.Load() != 0 {
				leakMu.Lock()
				s, c, v := leakedSecret, leakedCode, leakedVerifier
				leakMu.Unlock()
				t.Fatalf("ExchangeCode followed %d redirect (hits=%d, secret=%q, code=%q, verifier=%q)",
					status, collectorHits.Load(), s, c, v)
			}
		})
	}
}

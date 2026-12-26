package sso

import (
	"context"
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

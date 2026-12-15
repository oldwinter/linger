package sso

import (
	"context"
	"crypto"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/hmac"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type testSigner struct {
	kid string
	alg string
	pub crypto.PublicKey
	prv crypto.PrivateKey
}

func newTestRSASigner(t *testing.T, kid string) testSigner {
	t.Helper()
	priv, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("generate rsa key: %v", err)
	}
	return testSigner{kid: kid, alg: AlgRS256, pub: &priv.PublicKey, prv: priv}
}

func newTestECSigner(t *testing.T, kid string) testSigner {
	t.Helper()
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("generate ecdsa key: %v", err)
	}
	return testSigner{kid: kid, alg: AlgES256, pub: &priv.PublicKey, prv: priv}
}

func newTestEd25519Signer(t *testing.T, kid string) testSigner {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate ed25519 key: %v", err)
	}
	return testSigner{kid: kid, alg: AlgEdDSA, pub: pub, prv: priv}
}

func (s testSigner) jwk(t *testing.T) JWK {
	t.Helper()
	j, err := MarshalPublicJWK(s.kid, s.pub)
	if err != nil {
		t.Fatalf("marshal jwk: %v", err)
	}
	return j
}

func (s testSigner) sign(t *testing.T, claims map[string]any) string {
	t.Helper()
	hdr := map[string]any{
		"alg": s.alg,
		"typ": "JWT",
	}
	if s.kid != "" {
		hdr["kid"] = s.kid
	}
	return signWithHeader(t, hdr, claims, s.prv)
}

func signWithHeader(t *testing.T, hdr, claims map[string]any, prv crypto.PrivateKey) string {
	t.Helper()
	hdrJSON, err := json.Marshal(hdr)
	if err != nil {
		t.Fatalf("marshal header: %v", err)
	}
	claimsJSON, err := json.Marshal(claims)
	if err != nil {
		t.Fatalf("marshal claims: %v", err)
	}
	signingInput := base64.RawURLEncoding.EncodeToString(hdrJSON) + "." +
		base64.RawURLEncoding.EncodeToString(claimsJSON)

	var sig []byte
	switch k := prv.(type) {
	case *rsa.PrivateKey:
		digest := sha256.Sum256([]byte(signingInput))
		sig, err = rsa.SignPKCS1v15(rand.Reader, k, crypto.SHA256, digest[:])
		if err != nil {
			t.Fatalf("rsa sign: %v", err)
		}
	case *ecdsa.PrivateKey:
		digest := sha256.Sum256([]byte(signingInput))
		r, sVal, signErr := ecdsa.Sign(rand.Reader, k, digest[:])
		if signErr != nil {
			t.Fatalf("ecdsa sign: %v", signErr)
		}
		sig = make([]byte, 64)
		r.FillBytes(sig[:32])
		sVal.FillBytes(sig[32:])
	case ed25519.PrivateKey:
		sig = ed25519.Sign(k, []byte(signingInput))
	case []byte:
		mac := hmac.New(sha256.New, k)
		_, _ = mac.Write([]byte(signingInput))
		sig = mac.Sum(nil)
	case nil:
		sig = nil
	default:
		t.Fatalf("unsupported test private key %T", prv)
	}

	return signingInput + "." + base64.RawURLEncoding.EncodeToString(sig)
}

type fakeOIDCIdP struct {
	server *httptest.Server

	mu            sync.RWMutex
	activeSigner  testSigner
	extraJWKs     []JWK
	pendingCodes  map[string]fakeAuthGrant
	discoveryHits atomic.Int64
	jwksHits      atomic.Int64
	tokenHits     atomic.Int64
	overrideJWKS  string
	redirectJWKS  string
}

type fakeAuthGrant struct {
	codeChallenge string
	nonce         string
	claims        map[string]any
}

func newFakeOIDCIdP(t *testing.T, initialSigner testSigner) *fakeOIDCIdP {
	t.Helper()
	idp := &fakeOIDCIdP{
		activeSigner: initialSigner,
		pendingCodes: make(map[string]fakeAuthGrant),
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/.well-known/openid-configuration", func(w http.ResponseWriter, r *http.Request) {
		idp.discoveryHits.Add(1)
		idp.mu.RLock()
		jwksURI := idp.server.URL + "/jwks"
		if idp.overrideJWKS != "" {
			jwksURI = idp.overrideJWKS
		}
		idp.mu.RUnlock()

		doc := DiscoveryDocument{
			Issuer:                idp.server.URL,
			AuthorizationEndpoint: idp.server.URL + "/authorize",
			TokenEndpoint:         idp.server.URL + "/token",
			JWKSUri:               jwksURI,
			UserInfoEndpoint:      idp.server.URL + "/userinfo",
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(doc)
	})

	mux.HandleFunc("/jwks", func(w http.ResponseWriter, r *http.Request) {
		idp.jwksHits.Add(1)
		idp.mu.RLock()
		redir := idp.redirectJWKS
		signer := idp.activeSigner
		extras := append([]JWK(nil), idp.extraJWKs...)
		idp.mu.RUnlock()

		if redir != "" {
			http.Redirect(w, r, redir, http.StatusFound)
			return
		}
		keys := append([]JWK{signer.jwk(t)}, extras...)
		raw, err := MarshalJWKS(keys...)
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(raw)
	})

	mux.HandleFunc("/token", func(w http.ResponseWriter, r *http.Request) {
		idp.tokenHits.Add(1)
		if err := r.ParseForm(); err != nil {
			http.Error(w, "bad form", http.StatusBadRequest)
			return
		}
		code := r.FormValue("code")
		verifier := r.FormValue("code_verifier")

		idp.mu.Lock()
		grant, ok := idp.pendingCodes[code]
		if ok {
			delete(idp.pendingCodes, code)
		}
		signer := idp.activeSigner
		idp.mu.Unlock()

		if !ok {
			http.Error(w, "invalid_grant", http.StatusBadRequest)
			return
		}
		if err := VerifyPKCES256(verifier, grant.codeChallenge); err != nil {
			http.Error(w, "invalid_pkce", http.StatusBadRequest)
			return
		}
		claims := make(map[string]any, len(grant.claims)+2)
		for k, v := range grant.claims {
			claims[k] = v
		}
		claims["iss"] = idp.server.URL
		claims["nonce"] = grant.nonce

		idToken := signer.sign(t, claims)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(TokenResponse{
			AccessToken: "fake-access-token",
			TokenType:   "Bearer",
			IDToken:     idToken,
			ExpiresIn:   3600,
		})
	})

	idp.server = httptest.NewServer(mux)
	t.Cleanup(idp.server.Close)
	return idp
}

func (idp *fakeOIDCIdP) approveAuthRequest(t *testing.T, authURL string, claims map[string]any) (code, state string) {
	t.Helper()
	parsed, err := url.Parse(authURL)
	if err != nil {
		t.Fatalf("parse auth url: %v", err)
	}
	q := parsed.Query()
	if q.Get("code_challenge_method") != PKCECodeChallengeMethodS256 {
		t.Fatalf("expected S256 code_challenge_method, got %q", q.Get("code_challenge_method"))
	}
	code = "auth-code-" + q.Get("state")[:8]
	idp.mu.Lock()
	idp.pendingCodes[code] = fakeAuthGrant{
		codeChallenge: q.Get("code_challenge"),
		nonce:         q.Get("nonce"),
		claims:        claims,
	}
	idp.mu.Unlock()
	return code, q.Get("state")
}

func TestFakeIdPFullFlowRS256ES256EdDSA(t *testing.T) {
	t.Parallel()

	fixedNow := time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC)
	signers := []testSigner{
		newTestRSASigner(t, "rsa-key-1"),
		newTestECSigner(t, "ec-key-1"),
		newTestEd25519Signer(t, "ed-key-1"),
	}

	for _, signer := range signers {
		t.Run(signer.alg, func(t *testing.T) {
			t.Parallel()

			idp := newFakeOIDCIdP(t, signer)
			// Include a non-signature encryption key and an oct key to ensure parser ignores them safely.
			idp.extraJWKs = []JWK{
				{KTY: "oct", KID: "sym-ignored", Use: "sig", Alg: "HS256"},
				{KTY: "RSA", KID: "enc-ignored", Use: "enc", N: "AAAA", E: "AQAB"},
			}

			client, err := NewClient(ProviderConfig{
				Preset:                PresetKeycloak,
				IssuerURL:             idp.server.URL,
				ClientID:              "linger-enterprise",
				ClientSecret:          "client-secret-fixture",
				RedirectURL:           "https://linger.corp.local/auth/oidc/callback",
				AllowPrivateLANIssuer: true,
				RoleMapping: RoleMappingConfig{
					GroupToRole: map[string]Role{
						"corp-owners": RoleOwner,
						"sec-admins":  RoleSecurityAdmin,
						"auditors":    RoleAuditor,
					},
				},
			}, WithClock(func() time.Time { return fixedNow }))
			if err != nil {
				t.Fatalf("NewClient: %v", err)
			}

			authReq, err := client.BuildAuthRequest(context.Background())
			if err != nil {
				t.Fatalf("BuildAuthRequest: %v", err)
			}
			if authReq.CodeChallengeMethod != PKCECodeChallengeMethodS256 {
				t.Fatalf("unexpected challenge method %q", authReq.CodeChallengeMethod)
			}
			if err := VerifyPKCES256(authReq.CodeVerifier, authReq.CodeChallenge); err != nil {
				t.Fatalf("VerifyPKCES256 failed: %v", err)
			}

			code, state := idp.approveAuthRequest(t, authReq.AuthorizationURL, map[string]any{
				"sub":            "user-42",
				"aud":            "linger-enterprise",
				"email":          "alice@corp.local",
				"email_verified": true,
				"name":           "Alice",
				"iat":            fixedNow.Add(-10 * time.Second).Unix(),
				"exp":            fixedNow.Add(10 * time.Minute).Unix(),
				"realm_access": map[string]any{
					"roles": []string{"sec-admins", "auditors"},
				},
			})

			res, err := client.CompleteAuth(context.Background(), authReq, state, code)
			if err != nil {
				t.Fatalf("CompleteAuth: %v", err)
			}
			if res.Claims.Subject != "user-42" || res.Claims.Email != "alice@corp.local" {
				t.Fatalf("unexpected claims: %+v", res.Claims)
			}
			if res.Role != RoleSecurityAdmin {
				t.Fatalf("got role %q, want %q", res.Role, RoleSecurityAdmin)
			}

			// Second auth flow should hit cached discovery & JWKS.
			authReq2, err := client.BuildAuthRequest(context.Background())
			if err != nil {
				t.Fatalf("second BuildAuthRequest: %v", err)
			}
			code2, state2 := idp.approveAuthRequest(t, authReq2.AuthorizationURL, map[string]any{
				"sub": "user-43",
				"aud": []string{"linger-enterprise", "other-app"},
				"azp": "linger-enterprise",
				"iat": fixedNow.Unix(),
				"exp": fixedNow.Add(5 * time.Minute).Unix(),
			})
			res2, err := client.CompleteAuth(context.Background(), authReq2, state2, code2)
			if err != nil {
				t.Fatalf("second CompleteAuth: %v", err)
			}
			if res2.Role != RoleMember {
				t.Fatalf("unmapped user got role %q, want safe fallback %q", res2.Role, RoleMember)
			}
			if idp.discoveryHits.Load() != 1 {
				t.Fatalf("expected 1 discovery request (cached), got %d", idp.discoveryHits.Load())
			}
			if idp.jwksHits.Load() != 1 {
				t.Fatalf("expected 1 JWKS request (cached), got %d", idp.jwksHits.Load())
			}
		})
	}
}

func TestAirGappedStaticJWKSVerificationZeroNetwork(t *testing.T) {
	t.Parallel()

	fixedNow := time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC)
	rsaSigner := newTestRSASigner(t, "offline-rsa")
	ecSigner := newTestECSigner(t, "offline-ec")
	edSigner := newTestEd25519Signer(t, "offline-ed")

	rawJWKS, err := MarshalJWKS(rsaSigner.jwk(t), ecSigner.jwk(t), edSigner.jwk(t))
	if err != nil {
		t.Fatalf("MarshalJWKS: %v", err)
	}

	// Point issuer to an unreachable address; static JWKS + manual endpoints must
	// perform zero network calls.
	client, err := NewClient(ProviderConfig{
		IssuerURL:             "https://idp.airgap.internal/realms/main",
		ClientID:              "linger-airgap",
		RedirectURL:           "https://linger.airgap.internal/callback",
		AuthorizationEndpoint: "https://idp.airgap.internal/realms/main/auth",
		TokenEndpoint:         "https://idp.airgap.internal/realms/main/token",
		StaticJWKSJSON:        string(rawJWKS),
		AllowPrivateLANIssuer: true,
	}, WithClock(func() time.Time { return fixedNow }))
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}

	authReq, err := client.BuildAuthRequest(context.Background())
	if err != nil {
		t.Fatalf("BuildAuthRequest offline: %v", err)
	}
	if !strings.HasPrefix(authReq.AuthorizationURL, "https://idp.airgap.internal/realms/main/auth?") {
		t.Fatalf("unexpected manual authorization URL: %s", authReq.AuthorizationURL)
	}

	for _, signer := range []testSigner{rsaSigner, ecSigner, edSigner} {
		tok := signer.sign(t, map[string]any{
			"iss":   "https://idp.airgap.internal/realms/main",
			"sub":   "offline-user-" + signer.alg,
			"aud":   "linger-airgap",
			"nonce": authReq.Nonce,
			"iat":   fixedNow.Add(-5 * time.Second).Unix(),
			"exp":   fixedNow.Add(10 * time.Minute).Unix(),
		})
		claims, err := client.VerifyIDToken(context.Background(), tok, authReq.Nonce)
		if err != nil {
			t.Fatalf("VerifyIDToken(%s) offline failed: %v", signer.alg, err)
		}
		if claims.Subject != "offline-user-"+signer.alg {
			t.Fatalf("unexpected subject: %q", claims.Subject)
		}
	}

	// Invalid static JWKS must fail fast in NewClient.
	_, err = NewClient(ProviderConfig{
		IssuerURL:      "https://idp.example.com",
		ClientID:       "client",
		StaticJWKSJSON: `{"keys":[{"kty":"oct","kid":"bad","alg":"HS256"}]}`,
	})
	if !errors.Is(err, ErrInvalidJWKS) {
		t.Fatalf("expected ErrInvalidJWKS for symmetric-only static JWKS, got %v", err)
	}
}

func TestJWKSKeyRotationRefreshesCache(t *testing.T) {
	t.Parallel()

	fixedNow := time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC)
	signerV1 := newTestEd25519Signer(t, "ed-v1")
	signerV2 := newTestEd25519Signer(t, "ed-v2")
	idp := newFakeOIDCIdP(t, signerV1)

	client, err := NewClient(ProviderConfig{
		IssuerURL:             idp.server.URL,
		ClientID:              "linger-rotate",
		AllowPrivateLANIssuer: true,
	}, WithClock(func() time.Time { return fixedNow }), WithMinJWKSRefreshInterval(0))
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}

	tok1 := signerV1.sign(t, map[string]any{
		"iss":   idp.server.URL,
		"sub":   "u1",
		"aud":   "linger-rotate",
		"nonce": "n1",
		"exp":   fixedNow.Add(5 * time.Minute).Unix(),
	})
	if _, err := client.VerifyIDToken(context.Background(), tok1, "n1"); err != nil {
		t.Fatalf("verify v1: %v", err)
	}

	// Rotate key on IdP.
	idp.mu.Lock()
	idp.activeSigner = signerV2
	idp.mu.Unlock()

	tok2 := signerV2.sign(t, map[string]any{
		"iss":   idp.server.URL,
		"sub":   "u2",
		"aud":   "linger-rotate",
		"nonce": "n2",
		"exp":   fixedNow.Add(5 * time.Minute).Unix(),
	})
	if _, err := client.VerifyIDToken(context.Background(), tok2, "n2"); err != nil {
		t.Fatalf("verify after rotation: %v", err)
	}
	if idp.jwksHits.Load() != 2 {
		t.Fatalf("expected 2 JWKS fetches across key rotation, got %d", idp.jwksHits.Load())
	}
}

func TestJWTVerificationSecurityRejections(t *testing.T) {
	t.Parallel()

	fixedNow := time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC)
	rsaSigner := newTestRSASigner(t, "k-rsa")
	otherRSASigner := newTestRSASigner(t, "k-rsa")
	ecSigner := newTestECSigner(t, "k-ec")

	rawJWKS, err := MarshalJWKS(rsaSigner.jwk(t), ecSigner.jwk(t))
	if err != nil {
		t.Fatalf("MarshalJWKS: %v", err)
	}
	keySet, err := ParseJWKS(rawJWKS)
	if err != nil {
		t.Fatalf("ParseJWKS: %v", err)
	}

	baseClaims := func() map[string]any {
		return map[string]any{
			"iss":   "https://idp.example.com",
			"sub":   "user-1",
			"aud":   "linger-client",
			"nonce": "expected-nonce",
			"iat":   fixedNow.Add(-1 * time.Minute).Unix(),
			"exp":   fixedNow.Add(10 * time.Minute).Unix(),
		}
	}
	opts := VerifyOptions{
		Issuer:      "https://idp.example.com",
		Audience:    "linger-client",
		Nonce:       "expected-nonce",
		Now:         func() time.Time { return fixedNow },
		ClockSkew:   30 * time.Second,
		MaxTokenAge: 15 * time.Minute,
	}

	// Build a tampered payload token (valid header + modified payload + original signature).
	validToken := rsaSigner.sign(t, baseClaims())
	parts := strings.Split(validToken, ".")
	tamperedClaims := baseClaims()
	tamperedClaims["sub"] = "admin-hijack"
	tamperedPayloadJSON, _ := json.Marshal(tamperedClaims)
	tamperedToken := parts[0] + "." + base64.RawURLEncoding.EncodeToString(tamperedPayloadJSON) + "." + parts[2]

	// Symmetric algorithm confusion: sign with RSA public key modulus bytes using HS256.
	rsaPub := rsaSigner.pub.(*rsa.PublicKey)
	hsConfusedToken := signWithHeader(t, map[string]any{
		"alg": "HS256",
		"kid": "k-rsa",
		"typ": "JWT",
	}, baseClaims(), rsaPub.N.Bytes())

	tests := []struct {
		name    string
		token   string
		wantErr error
	}{
		{
			name:    "alg none lowercase",
			token:   signWithHeader(t, map[string]any{"alg": "none", "typ": "JWT"}, baseClaims(), nil),
			wantErr: ErrAlgNone,
		},
		{
			name:    "alg None mixed case",
			token:   signWithHeader(t, map[string]any{"alg": "None", "typ": "JWT"}, baseClaims(), nil),
			wantErr: ErrAlgNone,
		},
		{
			name:    "empty alg",
			token:   signWithHeader(t, map[string]any{"alg": "", "typ": "JWT"}, baseClaims(), nil),
			wantErr: ErrAlgNone,
		},
		{
			name:    "symmetric HS256 confusion",
			token:   hsConfusedToken,
			wantErr: ErrSymmetricAlgForbidden,
		},
		{
			name:    "unsupported PS256",
			token:   signWithHeader(t, map[string]any{"alg": "PS256", "kid": "k-rsa"}, baseClaims(), rsaSigner.prv),
			wantErr: ErrUnsupportedAlg,
		},
		{
			name:    "wrong issuer",
			token:   rsaSigner.sign(t, withOverride(baseClaims(), "iss", "https://evil.example.com")),
			wantErr: ErrInvalidIssuer,
		},
		{
			name:    "wrong audience",
			token:   rsaSigner.sign(t, withOverride(baseClaims(), "aud", "other-client")),
			wantErr: ErrInvalidAudience,
		},
		{
			name: "multi audience wrong azp",
			token: rsaSigner.sign(t, func() map[string]any {
				c := baseClaims()
				c["aud"] = []string{"linger-client", "other-client"}
				c["azp"] = "other-client"
				return c
			}()),
			wantErr: ErrInvalidAudience,
		},
		{
			name:    "wrong nonce",
			token:   rsaSigner.sign(t, withOverride(baseClaims(), "nonce", "wrong-nonce")),
			wantErr: ErrInvalidNonce,
		},
		{
			name: "missing nonce",
			token: rsaSigner.sign(t, func() map[string]any {
				c := baseClaims()
				delete(c, "nonce")
				return c
			}()),
			wantErr: ErrInvalidNonce,
		},
		{
			name:    "expired token",
			token:   rsaSigner.sign(t, withOverride(baseClaims(), "exp", fixedNow.Add(-2*time.Minute).Unix())),
			wantErr: ErrTokenExpired,
		},
		{
			name: "missing exp",
			token: rsaSigner.sign(t, func() map[string]any {
				c := baseClaims()
				delete(c, "exp")
				return c
			}()),
			wantErr: ErrTokenExpired,
		},
		{
			name:    "nbf in future",
			token:   rsaSigner.sign(t, withOverride(baseClaims(), "nbf", fixedNow.Add(5*time.Minute).Unix())),
			wantErr: ErrTokenNotYetValid,
		},
		{
			name:    "iat in future",
			token:   rsaSigner.sign(t, withOverride(baseClaims(), "iat", fixedNow.Add(5*time.Minute).Unix())),
			wantErr: ErrTokenIssuedInFuture,
		},
		{
			name:    "iat too old",
			token:   rsaSigner.sign(t, withOverride(baseClaims(), "iat", fixedNow.Add(-20*time.Minute).Unix())),
			wantErr: ErrTokenTooOld,
		},
		{
			name:    "tampered payload",
			token:   tamperedToken,
			wantErr: ErrInvalidSignature,
		},
		{
			name:    "signed with wrong private key",
			token:   otherRSASigner.sign(t, baseClaims()),
			wantErr: ErrInvalidSignature,
		},
		{
			name:    "malformed segment count",
			token:   "only.two",
			wantErr: ErrMalformedJWT,
		},
		{
			name:    "whitespace in token",
			token:   validToken + "\n",
			wantErr: ErrMalformedJWT,
		},
		{
			name:    "missing subject",
			token:   rsaSigner.sign(t, withOverride(baseClaims(), "sub", "")),
			wantErr: ErrInvalidSubject,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			_, err := VerifyIDToken(tc.token, keySet, opts)
			if !errors.Is(err, tc.wantErr) {
				t.Fatalf("VerifyIDToken(%s): err=%v, want %v", tc.name, err, tc.wantErr)
			}
		})
	}
}

func TestRoleMappingAndSafeFallback(t *testing.T) {
	t.Parallel()

	cfg := RoleMappingConfig{
		ClaimPaths: []string{"groups", "realm_access.roles", "department_ids", "department"},
		GroupToRole: map[string]Role{
			"exec-owners":   RoleOwner,
			"secops":        RoleSecurityAdmin,
			"compliance":    RoleAuditor,
			"dept-100":      RoleSecurityAdmin,
			"42":            RoleAuditor,
			"invalid-entry": Role("super_root"),
		},
		CaseInsensitive: true,
	}

	cases := []struct {
		name   string
		claims map[string]any
		want   Role
	}{
		{
			name:   "highest privilege wins across claims",
			claims: map[string]any{"groups": []any{"compliance", "EXEC-OWNERS"}, "realm_access": map[string]any{"roles": []any{"secops"}}},
			want:   RoleOwner,
		},
		{
			name:   "keycloak nested realm_access",
			claims: map[string]any{"realm_access": map[string]any{"roles": []any{"secops"}}},
			want:   RoleSecurityAdmin,
		},
		{
			name:   "feishu department_ids",
			claims: map[string]any{"department_ids": []any{"dept-100"}},
			want:   RoleSecurityAdmin,
		},
		{
			name:   "wecom numeric department id",
			claims: map[string]any{"department": []any{json.Number("42")}},
			want:   RoleAuditor,
		},
		{
			name:   "invalid role entry falls back to member",
			claims: map[string]any{"groups": []any{"invalid-entry"}},
			want:   RoleMember,
		},
		{
			name:   "unmatched group falls back to member",
			claims: map[string]any{"groups": []any{"engineering"}},
			want:   RoleMember,
		},
		{
			name:   "missing groups claim falls back to member",
			claims: map[string]any{"sub": "u-1"},
			want:   RoleMember,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got := MapRole(&IDTokenClaims{RawClaims: tc.claims}, cfg)
			if got != tc.want {
				t.Fatalf("MapRole(%s) = %q, want %q", tc.name, got, tc.want)
			}
		})
	}
}

type staticResolver struct {
	addrs map[string][]netip.Addr
}

func (r staticResolver) LookupNetIP(_ context.Context, _, host string) ([]netip.Addr, error) {
	if ips, ok := r.addrs[host]; ok {
		return ips, nil
	}
	return nil, errors.New("not found")
}

func TestSSRFProtectionBlocksIMDSAndSchemes(t *testing.T) {
	t.Parallel()

	allowLAN := SSRFPolicy{AllowPrivateLANIssuer: true}
	denyLAN := SSRFPolicy{AllowPrivateLANIssuer: false}

	// Non-HTTP(S) schemes and cloud IMDS must ALWAYS be blocked even with AllowPrivateLANIssuer=true.
	alwaysBlocked := []struct {
		rawURL  string
		wantErr error
	}{
		{"http://169.254.169.254/latest/meta-data/", ErrIMDSBlocked},
		{"https://169.254.169.254/.well-known/openid-configuration", ErrIMDSBlocked},
		{"http://169.254.170.2/v2/credentials", ErrIMDSBlocked},
		{"http://100.100.100.200/latest/meta-data/", ErrIMDSBlocked},
		{"http://[fd00:ec2::254]/latest/meta-data/", ErrIMDSBlocked},
		{"http://[::ffff:169.254.169.254]/latest/meta-data/", ErrIMDSBlocked},
		{"http://metadata.google.internal/computeMetadata/v1/", ErrIMDSBlocked},
		{"file:///etc/passwd", ErrInvalidScheme},
		{"gopher://127.0.0.1:6379/_INFO", ErrInvalidScheme},
		{"ftp://idp.corp.local/jwks.json", ErrInvalidScheme},
		{"http://user:pass@10.0.0.5/oidc", ErrSSRFBlocked},
	}

	for _, tc := range alwaysBlocked {
		if _, err := ValidateEndpointURL(tc.rawURL, allowLAN); !errors.Is(err, tc.wantErr) {
			t.Fatalf("ValidateEndpointURL(%q, allowLAN): err=%v, want %v", tc.rawURL, err, tc.wantErr)
		}
	}

	// Private LAN IPs are blocked when AllowPrivateLANIssuer=false and allowed when true.
	for _, lanURL := range []string{"https://10.20.0.5/realms/main", "https://192.168.1.50:8443/oidc", "http://127.0.0.1:8080/oidc"} {
		if _, err := ValidateEndpointURL(lanURL, denyLAN); !errors.Is(err, ErrPrivateLANBlocked) {
			t.Fatalf("ValidateEndpointURL(%q, denyLAN): err=%v, want ErrPrivateLANBlocked", lanURL, err)
		}
		if _, err := ValidateEndpointURL(lanURL, allowLAN); err != nil {
			t.Fatalf("ValidateEndpointURL(%q, allowLAN): unexpected err=%v", lanURL, err)
		}
	}

	// DNS rebinding to cloud IMDS must be blocked at DialContext time.
	rebindClient, err := NewClient(ProviderConfig{
		IssuerURL:             "https://rebind-idp.corp.local",
		ClientID:              "linger",
		AllowPrivateLANIssuer: true,
	}, WithResolver(staticResolver{
		addrs: map[string][]netip.Addr{
			"rebind-idp.corp.local": {netip.MustParseAddr("169.254.169.254")},
		},
	}))
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	if _, err := rebindClient.Discover(context.Background()); !errors.Is(err, ErrIMDSBlocked) {
		t.Fatalf("expected ErrIMDSBlocked on DNS rebind to IMDS, got %v", err)
	}

	// Redirect from LAN IdP JWKS to IMDS must be blocked.
	idp := newFakeOIDCIdP(t, newTestEd25519Signer(t, "k1"))
	idp.redirectJWKS = "http://169.254.169.254/latest/meta-data/"
	redirClient, err := NewClient(ProviderConfig{
		IssuerURL:             idp.server.URL,
		ClientID:              "linger",
		AllowPrivateLANIssuer: true,
	})
	if err != nil {
		t.Fatalf("NewClient redirect test: %v", err)
	}
	if _, err := redirClient.VerifyIDToken(context.Background(), "a.b.c", ""); !errors.Is(err, ErrIMDSBlocked) {
		t.Fatalf("expected ErrIMDSBlocked on redirect to IMDS, got %v", err)
	}

	// Discovery response pointing jwks_uri to IMDS must be rejected.
	idp2 := newFakeOIDCIdP(t, newTestEd25519Signer(t, "k2"))
	idp2.overrideJWKS = "http://169.254.169.254/jwks"
	poisonClient, err := NewClient(ProviderConfig{
		IssuerURL:             idp2.server.URL,
		ClientID:              "linger",
		AllowPrivateLANIssuer: true,
	})
	if err != nil {
		t.Fatalf("NewClient poison test: %v", err)
	}
	if _, err := poisonClient.Discover(context.Background()); !errors.Is(err, ErrIMDSBlocked) {
		t.Fatalf("expected ErrIMDSBlocked on poisoned discovery jwks_uri, got %v", err)
	}
}

func TestCompleteAuthRejectsStateMismatch(t *testing.T) {
	t.Parallel()

	idp := newFakeOIDCIdP(t, newTestEd25519Signer(t, "k-state"))
	client, err := NewClient(ProviderConfig{
		IssuerURL:             idp.server.URL,
		ClientID:              "linger",
		RedirectURL:           "https://linger.corp.local/callback",
		AllowPrivateLANIssuer: true,
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	authReq, err := client.BuildAuthRequest(context.Background())
	if err != nil {
		t.Fatalf("BuildAuthRequest: %v", err)
	}
	if _, err := client.CompleteAuth(context.Background(), authReq, "wrong-state", "code"); !errors.Is(err, ErrInvalidState) {
		t.Fatalf("expected ErrInvalidState, got %v", err)
	}
}

func withOverride(base map[string]any, k string, v any) map[string]any {
	out := make(map[string]any, len(base)+1)
	for key, val := range base {
		out[key] = val
	}
	out[k] = v
	return out
}

func TestSSRFBlocksZonedIPv6LoopbackLinkLocalAndIMDS(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name            string
		addr            string
		allowPrivateLAN bool
		wantErr         error
	}{
		{"loopback_zoned", "::1%lo0", false, ErrSSRFBlocked},
		{"loopback_zoned_lan_true", "::1%lo0", true, ErrSSRFBlocked},
		{"linklocal_zoned", "fe80::1%en0", true, ErrIMDSBlocked},
		{"aws_ipv6_imds_zoned", "fd00:ec2::254%en0", true, ErrIMDSBlocked},
		{"unspecified_zoned", "::%lo0", true, ErrSSRFBlocked},
		{"multicast_zoned", "ff02::1%en0", true, ErrSSRFBlocked},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			ip := netip.MustParseAddr(tc.addr)
			policy := SSRFPolicy{AllowPrivateLANIssuer: tc.allowPrivateLAN}
			if err := ValidateIP(ip, policy); !errors.Is(err, tc.wantErr) {
				t.Fatalf("ValidateIP(%q, allowPrivateLAN=%v) = %v, want %v", tc.addr, tc.allowPrivateLAN, err, tc.wantErr)
			}
		})
	}

	// ValidateEndpointURL must reject percent-encoded IPv6 zones.
	for _, rawURL := range []string{
		"http://[::1%25lo0]:8080/secret",
		"http://[fd00:ec2::254%25en0]/latest/meta-data/",
		"http://[fe80::1%25en0]/",
	} {
		if _, err := ValidateEndpointURL(rawURL, SSRFPolicy{AllowPrivateLANIssuer: false}); !errors.Is(err, ErrSSRFBlocked) {
			t.Fatalf("ValidateEndpointURL(%q) = %v, want ErrSSRFBlocked", rawURL, err)
		}
	}

	// Live HTTP client must refuse dialing zoned IPv6 loopback even when a real server listens on [::1].
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("LOOPBACK_INTERNAL_SECRET_OK"))
	}))
	srv.Start()
	defer srv.Close()

	client := NewSafeHTTPClient(SSRFPolicy{AllowPrivateLANIssuer: false})
	if resp, err := client.Get("http://[::1%25lo0]:" + srv.Listener.Addr().String()[strings.LastIndex(srv.Listener.Addr().String(), ":")+1:] + "/secret"); err == nil {
		_ = resp.Body.Close()
		t.Fatalf("NewSafeHTTPClient unexpectedly dialed zoned loopback IPv6 with status=%d", resp.StatusCode)
	} else if !errors.Is(err, ErrSSRFBlocked) {
		t.Fatalf("NewSafeHTTPClient zoned loopback err=%v, want ErrSSRFBlocked", err)
	}
}

func TestSSRFIPv6SpecialPrefixParity(t *testing.T) {
	t.Parallel()

	vectors := []struct {
		name   string
		rawURL string
		addr   string
	}{
		{"nat64_well_known_imds", "https://[64:ff9b::169.254.169.254]/", "64:ff9b::169.254.169.254"},
		{"nat64_local_use", "https://[64:ff9b:1::7f00:1]/", "64:ff9b:1::7f00:1"},
		{"6to4_imds", "https://[2002:a9fe:a9fe::1]/", "2002:a9fe:a9fe::1"},
		{"site_local", "https://[fec0::1]/", "fec0::1"},
		{"teredo", "https://[2001::1]/", "2001::1"},
		{"zoned_nat64", "https://[64:ff9b::7f00:1%25en0]/", "64:ff9b::7f00:1%en0"},
	}
	for _, allowLAN := range []bool{false, true} {
		policy := SSRFPolicy{AllowPrivateLANIssuer: allowLAN}
		for _, tc := range vectors {
			if _, err := ValidateEndpointURL(tc.rawURL, policy); !errors.Is(err, ErrSSRFBlocked) {
				t.Errorf("ValidateEndpointURL(%s, allowLAN=%v) = %v, want ErrSSRFBlocked", tc.name, allowLAN, err)
			}
			ip := netip.MustParseAddr(tc.addr)
			if err := ValidateIP(ip, policy); !errors.Is(err, ErrSSRFBlocked) {
				t.Errorf("ValidateIP(%s, allowLAN=%v) = %v, want ErrSSRFBlocked", tc.name, allowLAN, err)
			}
		}
	}
}

func TestSSRFBlocksTrailingDotIPv4Literals(t *testing.T) {
	t.Parallel()

	for _, rawURL := range []string{
		"https://169.254.169.254./",
		"https://169.254.169.254../",
		"https://100.100.100.200./",
	} {
		for _, allowLAN := range []bool{false, true} {
			if _, err := ValidateEndpointURL(rawURL, SSRFPolicy{AllowPrivateLANIssuer: allowLAN}); !errors.Is(err, ErrSSRFBlocked) {
				t.Errorf("ValidateEndpointURL(%q, allowLAN=%v) = %v, want ErrSSRFBlocked", rawURL, allowLAN, err)
			}
		}
	}
	if _, err := ValidateEndpointURL("https://127.0.0.1./", SSRFPolicy{AllowPrivateLANIssuer: false}); !errors.Is(err, ErrSSRFBlocked) {
		t.Errorf("ValidateEndpointURL(127.0.0.1., allowLAN=false) = %v, want ErrSSRFBlocked", err)
	}
}

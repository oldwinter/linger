package enterprise_test

import (
	"bytes"
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/app"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/license"
	"github.com/simplexai-labs/linger/apps/teamhub/tests/testsupport/database"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const (
	e2eTenantID      = "tenant_acme"
	e2eOwnerEmail    = "alice@example.com"
	e2eOwnerPassword = "teamhub-dev-alice"
	e2eKeyID         = "e2e-lic-k1"
)

var (
	databases database.Suite

	licenseToolOnce sync.Once
	licenseToolDir  string
	licenseToolBin  string
	licenseToolErr  error
)

func TestMain(m *testing.M) {
	code := databases.Run(m)
	if licenseToolDir != "" {
		_ = os.RemoveAll(licenseToolDir)
	}
	os.Exit(code)
}

func getLicenseToolBinary(t *testing.T) string {
	t.Helper()
	licenseToolOnce.Do(func() {
		dir, err := os.MkdirTemp("", "lingerx-license-tool-e2e-")
		if err != nil {
			licenseToolErr = err
			return
		}
		licenseToolDir = dir
		binPath := filepath.Join(dir, "lingerx-license-tool")
		cmd := exec.Command("go", "build", "-trimpath", "-o", binPath, "../../../cmd/license-tool")
		out, err := cmd.CombinedOutput()
		if err != nil {
			licenseToolErr = fmt.Errorf("build lingerx-license-tool: %w\n%s", err, string(out))
			return
		}
		licenseToolBin = binPath
	})
	if licenseToolErr != nil {
		t.Fatal(licenseToolErr)
	}
	return licenseToolBin
}

func runLicenseTool(t *testing.T, args ...string) (int, string, string) {
	t.Helper()
	bin := getLicenseToolBinary(t)
	cmd := exec.Command(bin, args...)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err := cmd.Run()
	exitCode := 0
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			exitCode = exitErr.ExitCode()
		} else {
			t.Fatalf("exec lingerx-license-tool %v: %v", args, err)
		}
	}
	return exitCode, stdout.String(), stderr.String()
}

type enterpriseEnvOptions struct {
	strictAirgap bool
}

type enterprisePGEnv struct {
	t           *testing.T
	pool        *pgxpool.Pool
	app         *app.App
	server      *httptest.Server
	ownerClient *http.Client
	privKeyPath string
	pubKeyPath  string
	pubKeyB64   string
	licSeq      atomic.Int64
}

func newEnterprisePGEnv(t *testing.T, opts enterpriseEnvOptions) *enterprisePGEnv {
	t.Helper()
	pool := databases.Pool(t)
	keyDir := t.TempDir()
	privPath := filepath.Join(keyDir, "signing.key.json")
	pubPath := filepath.Join(keyDir, "signing.pub")

	code, stdout, stderr := runLicenseTool(t,
		"keygen",
		"--key-id", e2eKeyID,
		"--out-private", privPath,
		"--out-public", pubPath,
	)
	if code != 0 {
		t.Fatalf("license-tool keygen failed (exit %d): stdout=%s stderr=%s", code, stdout, stderr)
	}
	pubRaw, err := os.ReadFile(pubPath)
	if err != nil {
		t.Fatalf("read public key: %v", err)
	}
	pubB64 := strings.TrimSpace(string(pubRaw))

	secretKey := make([]byte, 32)
	if _, err := rand.Read(secretKey); err != nil {
		t.Fatalf("generate secretbox key: %v", err)
	}

	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen enterprise test server: %v", err)
	}
	serverURL := "http://" + listener.Addr().String()
	serverStarted := false
	defer func() {
		if !serverStarted {
			_ = listener.Close()
		}
	}()

	cfg := config.ForTest(func(c *config.Config) {
		c.DatabaseURL = pool.Config().ConnString()
		c.PublicWebURL = serverURL
		c.ArtifactStorageRoot = t.TempDir()
		c.CookieName = "teamhub_session"
		c.SessionTTL = 2 * time.Hour
		c.Enterprise.Mode = true
		c.Enterprise.OrgSlug = "acme-corp"
		c.Enterprise.OrgName = "Acme Enterprise Corp"
		c.Enterprise.LicensePublicKey = e2eKeyID + "=" + pubB64
		c.Enterprise.StrictAirgap = opts.strictAirgap
		c.Enterprise.AuditRetentionDays = 365
		c.ExternalApps.SecretEncryptionKey = base64.StdEncoding.EncodeToString(secretKey)
		c.Jobs.RiverTestOnly = true
		c.Jobs.SoftStopTimeout = 2 * time.Second
	})

	ctx := context.Background()
	application, err := app.New(ctx, cfg, app.Deps{})
	if err != nil {
		t.Fatalf("app.New: %v", err)
	}
	if err := application.StartWorkers(
		ctx,
		app.SkillInstall,
		app.SkillPackageProbe,
		app.RoomDocumentJobs,
		app.AgentCredentialSweep,
		app.PersonalWikiJobs,
		app.JobQueue,
		app.DocumentTextJobs,
		app.ReminderJobs,
	); err != nil {
		application.Close()
		t.Fatalf("StartWorkers: %v", err)
	}
	t.Cleanup(application.Close)

	server := httptest.NewUnstartedServer(application.Handler())
	server.Listener = listener
	server.Start()
	serverStarted = true
	t.Cleanup(server.Close)

	ownerClient := newCookieClient(t)
	env := &enterprisePGEnv{
		t:           t,
		pool:        pool,
		app:         application,
		server:      server,
		ownerClient: ownerClient,
		privKeyPath: privPath,
		pubKeyPath:  pubPath,
		pubKeyB64:   pubB64,
	}

	env.loginWithPassword(ownerClient, e2eOwnerEmail, e2eOwnerPassword)

	// Bootstrap Alice as enterprise owner in PostgreSQL via /v0/me.
	status, body := env.doJSON(ownerClient, http.MethodGet, "/v0/me", nil)
	if status != http.StatusOK {
		t.Fatalf("owner /v0/me: status=%d body=%s", status, string(body))
	}
	if !strings.Contains(string(body), `"org_role":"owner"`) {
		t.Fatalf("expected owner enterprise bootstrap in /v0/me, got: %s", string(body))
	}
	return env
}

func newCookieClient(t *testing.T) *http.Client {
	t.Helper()
	jar, err := cookiejar.New(nil)
	if err != nil {
		t.Fatalf("cookiejar.New: %v", err)
	}
	return &http.Client{
		Jar:     jar,
		Timeout: 20 * time.Second,
	}
}

func (e *enterprisePGEnv) loginWithPassword(client *http.Client, email, password string) {
	e.t.Helper()
	status, body := e.doJSON(client, http.MethodPost, "/v0/auth/login", map[string]string{
		"identifier": email,
		"password":   password,
	})
	if status != http.StatusOK {
		e.t.Fatalf("login %s failed: status=%d body=%s", email, status, string(body))
	}
}

func (e *enterprisePGEnv) doJSON(client *http.Client, method, path string, payload any, extraHeaders ...[2]string) (int, []byte) {
	e.t.Helper()
	if client == nil {
		client = &http.Client{Timeout: 20 * time.Second}
	}
	var bodyReader io.Reader
	if payload != nil {
		encoded, err := json.Marshal(payload)
		if err != nil {
			e.t.Fatalf("marshal payload for %s %s: %v", method, path, err)
		}
		bodyReader = bytes.NewReader(encoded)
	}
	req, err := http.NewRequest(method, e.server.URL+path, bodyReader)
	if err != nil {
		e.t.Fatalf("NewRequest %s %s: %v", method, path, err)
	}
	if payload != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	for _, kv := range extraHeaders {
		req.Header.Set(kv[0], kv[1])
	}
	resp, err := client.Do(req)
	if err != nil {
		e.t.Fatalf("Do %s %s: %v", method, path, err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		e.t.Fatalf("ReadAll %s %s: %v", method, path, err)
	}
	return resp.StatusCode, raw
}

func (e *enterprisePGEnv) issueLicenseFile(notBefore, expiresAt time.Time, graceDays, seatCap, maxNodes int, modules string) (string, license.Envelope) {
	e.t.Helper()
	seq := e.licSeq.Add(1)
	licPath := filepath.Join(e.t.TempDir(), fmt.Sprintf("e2e-%d.lingerx-license", seq))
	licID := fmt.Sprintf("lic_e2e_%d_%d", time.Now().UnixNano(), seq)
	code, stdout, stderr := runLicenseTool(e.t,
		"issue",
		"--private-key", e.privKeyPath,
		"--license-id", licID,
		"--customer-name", "Acme Enterprise Corp",
		"--customer-org-id", "org_acme_e2e",
		"--edition", "airgap_enterprise",
		"--seat-cap", fmt.Sprintf("%d", seatCap),
		"--max-inference-nodes", fmt.Sprintf("%d", maxNodes),
		"--not-before", notBefore.UTC().Format(time.RFC3339),
		"--expires-at", expiresAt.UTC().Format(time.RFC3339),
		"--grace-period-days", fmt.Sprintf("%d", graceDays),
		"--modules", modules,
		"--out", licPath,
	)
	if code != 0 {
		e.t.Fatalf("license-tool issue failed (exit %d): stdout=%s stderr=%s", code, stdout, stderr)
	}
	raw, err := os.ReadFile(licPath)
	if err != nil {
		e.t.Fatalf("read issued license file: %v", err)
	}
	var env license.Envelope
	if err := json.Unmarshal(raw, &env); err != nil {
		e.t.Fatalf("decode license envelope: %v", err)
	}
	return licPath, env
}

func (e *enterprisePGEnv) installLicenseEnvelope(env license.Envelope) httpapi.EnterpriseLicenseResponse {
	e.t.Helper()
	// Ensure distinct installed_at ordering in PostgreSQL across rapid sequential uploads.
	time.Sleep(15 * time.Millisecond)
	status, body := e.doJSON(e.ownerClient, http.MethodPut, "/v0/tenants/"+e2eTenantID+"/enterprise/license", map[string]any{
		"envelope": env,
	})
	if status != http.StatusOK {
		e.t.Fatalf("PUT /enterprise/license failed: status=%d body=%s", status, string(body))
	}
	var resp httpapi.EnterpriseLicenseResponse
	if err := json.Unmarshal(body, &resp); err != nil {
		e.t.Fatalf("decode license response: %v", err)
	}
	return resp
}

func (e *enterprisePGEnv) installActiveLicense(seatCap, maxNodes int) httpapi.EnterpriseLicenseResponse {
	e.t.Helper()
	now := time.Now().UTC()
	_, env := e.issueLicenseFile(now.Add(-time.Hour), now.Add(30*24*time.Hour), 14, seatCap, maxNodes, "all")
	resp := e.installLicenseEnvelope(env)
	if resp.Decision.State != httpapi.EnterpriseLicenseStateActive {
		e.t.Fatalf("expected active license state, got %s", resp.Decision.State)
	}
	return resp
}

type invitedMemberSession struct {
	client    *http.Client
	memberID  string
	accountID string
	actorID   string
	email     string
}

func (e *enterprisePGEnv) inviteAndLoginMember(email, role, displayName, password string) invitedMemberSession {
	e.t.Helper()
	base := "/v0/tenants/" + e2eTenantID + "/enterprise"
	invStatus, invBody := e.doJSON(e.ownerClient, http.MethodPost, base+"/members/invitations", map[string]any{
		"email": email,
		"role":  role,
	})
	if invStatus != http.StatusCreated {
		e.t.Fatalf("create invitation for %s: status=%d body=%s", email, invStatus, string(invBody))
	}
	var invResp httpapi.CreateEnterpriseMemberInvitationResponse
	if err := json.Unmarshal(invBody, &invResp); err != nil {
		e.t.Fatalf("decode invitation response: %v", err)
	}

	accStatus, accBody := e.doJSON(nil, http.MethodPost, "/v0/enterprise/invitations/accept", map[string]any{
		"invite_token": invResp.InviteToken,
		"display_name": displayName,
		"password":     password,
	})
	if accStatus != http.StatusOK {
		e.t.Fatalf("accept invitation for %s: status=%d body=%s", email, accStatus, string(accBody))
	}
	var accepted struct {
		Member httpapi.EnterpriseMember `json:"member"`
	}
	if err := json.Unmarshal(accBody, &accepted); err != nil {
		e.t.Fatalf("decode accepted invitation: %v", err)
	}

	memberClient := newCookieClient(e.t)
	e.loginWithPassword(memberClient, email, password)
	var actorID string
	if accepted.Member.ActorId != nil {
		actorID = *accepted.Member.ActorId
	}
	return invitedMemberSession{
		client:    memberClient,
		memberID:  accepted.Member.Id,
		accountID: accepted.Member.AccountId,
		actorID:   actorID,
		email:     email,
	}
}

type fakeOIDCUser struct {
	Sub    string
	Email  string
	Name   string
	Groups []string
}

type fakeOIDCAuthCode struct {
	ClientID      string
	RedirectURI   string
	Nonce         string
	CodeChallenge string
	User          fakeOIDCUser
}

type fakeOIDCIdP struct {
	server  *httptest.Server
	privKey *rsa.PrivateKey
	kid     string

	mu       sync.Mutex
	nextUser fakeOIDCUser
	codes    map[string]fakeOIDCAuthCode
}

func startFakeOIDCIdP(t *testing.T) *fakeOIDCIdP {
	t.Helper()
	priv, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("generate RSA key for fake OIDC IdP: %v", err)
	}
	idp := &fakeOIDCIdP{
		privKey: priv,
		kid:     "fake-idp-rsa-1",
		codes:   make(map[string]fakeOIDCAuthCode),
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/.well-known/openid-configuration", func(w http.ResponseWriter, _ *http.Request) {
		issuer := idp.server.URL
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"issuer":                                issuer,
			"authorization_endpoint":                issuer + "/authorize",
			"token_endpoint":                        issuer + "/token",
			"jwks_uri":                              issuer + "/jwks.json",
			"response_types_supported":              []string{"code"},
			"subject_types_supported":               []string{"public"},
			"id_token_signing_alg_values_supported": []string{"RS256"},
			"code_challenge_methods_supported":      []string{"S256"},
		})
	})
	mux.HandleFunc("/jwks.json", func(w http.ResponseWriter, _ *http.Request) {
		pub := idp.privKey.PublicKey
		nB64 := base64.RawURLEncoding.EncodeToString(pub.N.Bytes())
		eBytes := big.NewInt(int64(pub.E)).Bytes()
		eB64 := base64.RawURLEncoding.EncodeToString(eBytes)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"keys": []map[string]any{{
				"kty": "RSA",
				"use": "sig",
				"alg": "RS256",
				"kid": idp.kid,
				"n":   nB64,
				"e":   eB64,
			}},
		})
	})
	mux.HandleFunc("/authorize", func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		if q.Get("code_challenge_method") != "S256" || q.Get("code_challenge") == "" {
			http.Error(w, "PKCE S256 required", http.StatusBadRequest)
			return
		}
		var codeBytes [16]byte
		_, _ = rand.Read(codeBytes[:])
		codeVal := base64.RawURLEncoding.EncodeToString(codeBytes[:])

		idp.mu.Lock()
		user := idp.nextUser
		idp.codes[codeVal] = fakeOIDCAuthCode{
			ClientID:      q.Get("client_id"),
			RedirectURI:   q.Get("redirect_uri"),
			Nonce:         q.Get("nonce"),
			CodeChallenge: q.Get("code_challenge"),
			User:          user,
		}
		idp.mu.Unlock()

		redir, err := url.Parse(q.Get("redirect_uri"))
		if err != nil {
			http.Error(w, "invalid redirect_uri", http.StatusBadRequest)
			return
		}
		rq := redir.Query()
		rq.Set("code", codeVal)
		rq.Set("state", q.Get("state"))
		redir.RawQuery = rq.Encode()
		http.Redirect(w, r, redir.String(), http.StatusFound)
	})
	mux.HandleFunc("/token", func(w http.ResponseWriter, r *http.Request) {
		if err := r.ParseForm(); err != nil {
			http.Error(w, "invalid form", http.StatusBadRequest)
			return
		}
		codeVal := r.FormValue("code")
		verifier := r.FormValue("code_verifier")

		idp.mu.Lock()
		rec, ok := idp.codes[codeVal]
		if ok {
			delete(idp.codes, codeVal)
		}
		idp.mu.Unlock()
		if !ok {
			http.Error(w, "invalid authorization code", http.StatusBadRequest)
			return
		}

		// Verify real PKCE S256 challenge.
		sum := sha256.Sum256([]byte(verifier))
		computedChallenge := base64.RawURLEncoding.EncodeToString(sum[:])
		if computedChallenge != rec.CodeChallenge {
			http.Error(w, "PKCE verification failed", http.StatusBadRequest)
			return
		}

		idToken, err := idp.signIDToken(rec)
		if err != nil {
			http.Error(w, "sign id_token failed", http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"access_token": "fake-access-token-" + rec.User.Sub,
			"token_type":   "Bearer",
			"expires_in":   3600,
			"id_token":     idToken,
		})
	})

	idp.server = httptest.NewServer(mux)
	t.Cleanup(idp.server.Close)
	return idp
}

func (idp *fakeOIDCIdP) setNextUser(u fakeOIDCUser) {
	idp.mu.Lock()
	defer idp.mu.Unlock()
	idp.nextUser = u
}

func (idp *fakeOIDCIdP) signIDToken(rec fakeOIDCAuthCode) (string, error) {
	headerJSON, err := json.Marshal(map[string]any{
		"alg": "RS256",
		"typ": "JWT",
		"kid": idp.kid,
	})
	if err != nil {
		return "", err
	}
	now := time.Now().UTC()
	claimsJSON, err := json.Marshal(map[string]any{
		"iss":            idp.server.URL,
		"sub":            rec.User.Sub,
		"aud":            rec.ClientID,
		"exp":            now.Add(15 * time.Minute).Unix(),
		"iat":            now.Unix(),
		"nonce":          rec.Nonce,
		"email":          rec.User.Email,
		"email_verified": true,
		"name":           rec.User.Name,
		"groups":         rec.User.Groups,
	})
	if err != nil {
		return "", err
	}
	signingInput := base64.RawURLEncoding.EncodeToString(headerJSON) + "." + base64.RawURLEncoding.EncodeToString(claimsJSON)
	digest := sha256.Sum256([]byte(signingInput))
	sig, err := rsa.SignPKCS1v15(rand.Reader, idp.privKey, crypto.SHA256, digest[:])
	if err != nil {
		return "", err
	}
	return signingInput + "." + base64.RawURLEncoding.EncodeToString(sig), nil
}

func completeOIDCLoginFlow(
	t *testing.T,
	env *enterprisePGEnv,
	idp *fakeOIDCIdP,
	providerSlug string,
	user fakeOIDCUser,
) (*http.Client, string, string) {
	t.Helper()
	idp.setNextUser(user)

	client := newCookieClient(t)
	redirectURI := env.server.URL + "/v0/enterprise/sso/" + providerSlug + "/callback"
	startStatus, startBody := env.doJSON(client, http.MethodPost, "/v0/enterprise/sso/"+providerSlug+"/start", map[string]any{
		"redirect_uri":    redirectURI,
		"post_login_path": "/",
	})
	if startStatus != http.StatusOK {
		t.Fatalf("SSO start for %s: status=%d body=%s", user.Email, startStatus, string(startBody))
	}
	var startResp httpapi.StartEnterpriseSSOLoginResponse
	if err := json.Unmarshal(startBody, &startResp); err != nil {
		t.Fatalf("decode SSO start response: %v", err)
	}

	// Hit fake OIDC /authorize without following redirect automatically so we can inspect code+state.
	noFollow := &http.Client{
		Timeout: 10 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	authResp, err := noFollow.Get(startResp.AuthorizationUrl)
	if err != nil {
		t.Fatalf("GET IdP authorize: %v", err)
	}
	defer authResp.Body.Close()
	if authResp.StatusCode != http.StatusFound {
		raw, _ := io.ReadAll(authResp.Body)
		t.Fatalf("IdP authorize status=%d body=%s", authResp.StatusCode, string(raw))
	}
	callbackURL := authResp.Header.Get("Location")
	parsedCB, err := url.Parse(callbackURL)
	if err != nil {
		t.Fatalf("parse callback Location %q: %v", callbackURL, err)
	}
	cbPath := parsedCB.Path + "?" + parsedCB.RawQuery

	// Complete callback using the same browser cookie jar holding linger_oidc_bind.
	cbStatus, cbBody := env.doJSON(client, http.MethodGet, cbPath, nil)
	if cbStatus != http.StatusOK {
		t.Fatalf("SSO callback for %s: status=%d body=%s", user.Email, cbStatus, string(cbBody))
	}
	var sess httpapi.Session
	if err := json.Unmarshal(cbBody, &sess); err != nil {
		t.Fatalf("decode SSO callback session: %v", err)
	}
	return client, sess.AccountId, cbPath
}

type fakeInferenceNode struct {
	name             string
	server           *httptest.Server
	failMode         atomic.Bool
	promptTokens     int64
	completionTokens int64

	gateMu           sync.Mutex
	blockNext        bool
	enteredCh        chan string
	releaseCh        chan struct{}
	active           atomic.Int32
	maxActive        atomic.Int32
	memberActive     atomic.Int32
	memberMaxActive  atomic.Int32
	arrivalMu        sync.Mutex
	arrivals         []string
	sawIncludeUsage  atomic.Bool
	totalServedCount atomic.Int32
}

func startFakeInferenceNode(t *testing.T, name string, promptTok, completionTok int64) *fakeInferenceNode {
	t.Helper()
	node := &fakeInferenceNode{
		name:             name,
		promptTokens:     promptTok,
		completionTokens: completionTok,
		enteredCh:        make(chan string, 32),
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/v1/models", func(w http.ResponseWriter, _ *http.Request) {
		if node.failMode.Load() {
			http.Error(w, "node unavailable", http.StatusServiceUnavailable)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"object": "list",
			"data": []map[string]any{{
				"id":       "qwen2.5-32b",
				"object":   "model",
				"owned_by": name,
			}},
		})
	})
	mux.HandleFunc("/v1/chat/completions", func(w http.ResponseWriter, r *http.Request) {
		if node.failMode.Load() {
			http.Error(w, "node overloaded", http.StatusServiceUnavailable)
			return
		}
		var reqBody struct {
			Model         string `json:"model"`
			Stream        bool   `json:"stream"`
			User          string `json:"user"`
			StreamOptions *struct {
				IncludeUsage bool `json:"include_usage"`
			} `json:"stream_options"`
		}
		raw, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(raw, &reqBody)
		if reqBody.Stream && reqBody.StreamOptions != nil && reqBody.StreamOptions.IncludeUsage {
			node.sawIncludeUsage.Store(true)
		}

		cur := node.active.Add(1)
		defer node.active.Add(-1)
		for {
			prev := node.maxActive.Load()
			if cur <= prev || node.maxActive.CompareAndSwap(prev, cur) {
				break
			}
		}

		if strings.HasPrefix(reqBody.User, "member-") {
			mc := node.memberActive.Add(1)
			defer node.memberActive.Add(-1)
			for {
				prev := node.memberMaxActive.Load()
				if mc <= prev || node.memberMaxActive.CompareAndSwap(prev, mc) {
					break
				}
			}
		}

		node.arrivalMu.Lock()
		node.arrivals = append(node.arrivals, reqBody.User)
		node.arrivalMu.Unlock()

		node.gateMu.Lock()
		shouldBlock := node.blockNext
		rel := node.releaseCh
		node.gateMu.Unlock()

		if shouldBlock {
			select {
			case node.enteredCh <- reqBody.User:
			default:
			}
			if rel != nil {
				<-rel
			}
		}

		node.totalServedCount.Add(1)
		totalTok := node.promptTokens + node.completionTokens

		if reqBody.Stream {
			w.Header().Set("Content-Type", "text/event-stream")
			w.WriteHeader(http.StatusOK)
			flusher, canFlush := w.(http.Flusher)
			chunk1 := fmt.Sprintf(`data: {"id":"chatcmpl-%s","object":"chat.completion.chunk","model":%q,"choices":[{"index":0,"delta":{"role":"assistant","content":"hello from %s"},"finish_reason":null}]}`+"\n\n",
				node.name, reqBody.Model, node.name)
			chunkUsage := fmt.Sprintf(`data: {"id":"chatcmpl-%s","object":"chat.completion.chunk","model":%q,"choices":[],"usage":{"prompt_tokens":%d,"completion_tokens":%d,"total_tokens":%d}}`+"\n\n",
				node.name, reqBody.Model, node.promptTokens, node.completionTokens, totalTok)
			_, _ = io.WriteString(w, chunk1)
			if canFlush {
				flusher.Flush()
			}
			_, _ = io.WriteString(w, chunkUsage)
			if canFlush {
				flusher.Flush()
			}
			_, _ = io.WriteString(w, "data: [DONE]\n\n")
			if canFlush {
				flusher.Flush()
			}
			return
		}

		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"id":     "chatcmpl-" + node.name,
			"object": "chat.completion",
			"model":  reqBody.Model,
			"choices": []map[string]any{{
				"index": 0,
				"message": map[string]any{
					"role":    "assistant",
					"content": "reply from " + node.name,
				},
				"finish_reason": "stop",
			}},
			"usage": map[string]any{
				"prompt_tokens":     node.promptTokens,
				"completion_tokens": node.completionTokens,
				"total_tokens":      totalTok,
			},
		})
	})

	node.server = httptest.NewServer(mux)
	t.Cleanup(node.server.Close)
	return node
}

func (n *fakeInferenceNode) setGate(enabled bool) chan struct{} {
	n.gateMu.Lock()
	defer n.gateMu.Unlock()
	n.blockNext = enabled
	if enabled {
		n.releaseCh = make(chan struct{})
		return n.releaseCh
	}
	n.releaseCh = nil
	return nil
}

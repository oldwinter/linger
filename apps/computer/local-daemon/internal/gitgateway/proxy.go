package gitgateway

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/netaddr"
)

const (
	capabilityTokenPrefix    = "lx_gitcap_" //nolint:gosec // Non-secret token prefix for ephemeral operation capability leases.
	capabilityTokenRandBytes = 32
	maxActiveLeases          = 2048
	maxAPIWriteBodyBytes     = 1 << 20 // 1 MiB
)

var (
	// ErrProxyClosed indicates a lease was requested after Proxy.Close.
	ErrProxyClosed = errors.New("git gateway proxy is closed")
	// ErrLeaseLimitReached indicates active operation leases hit the safety cap.
	ErrLeaseLimitReached = errors.New("git gateway active lease limit reached")
	// ErrPolicyDisabled indicates a lease was requested while policy.Enabled is false.
	ErrPolicyDisabled = errors.New("git gateway policy is disabled")
)

// ProxyOptions configures a host-side loopback Git & GitHub capability proxy.
type ProxyOptions struct {
	Policy             Policy
	Tokens             TokenSource
	Logger             *slog.Logger
	Transport          http.RoundTripper
	GitUpstreamBaseURL string // Defaults to "https://github.com"
	APIUpstreamBaseURL string // Defaults to "https://api.github.com"
	MaxReceivePackSize int64  // Defaults to DefaultMaxReceivePackBytes
}

// OperationLeaseSpec defines the per-Operation policy scope for a capability token.
type OperationLeaseSpec struct {
	OperationID   string
	AgentID       string
	ReadOnlySweep bool
}

// Lease is an active per-Operation loopback capability grant. Call Release
// immediately when the Operation ends or cancels.
type Lease struct {
	CapabilityToken  string
	GitBaseURL       string // e.g. http://127.0.0.1:<port>/git
	APIBaseURL       string // e.g. http://127.0.0.1:<port>/api
	ReadOnlySweep    bool
	AllowedRepos     []string
	GlobalConfigPath string
	AuthHeaderPath   string
	LeaseDir         string
	Release          func()
}

type activeLease struct {
	token         string
	operationID   string
	agentID       string
	readOnlySweep bool
	createdAt     time.Time
	leaseDir      string
	globalConfig  string
	authHeader    string
}

// Proxy serves Git Smart HTTP (/git/...) and GitHub REST API (/api/...) over a
// strict 127.0.0.1 loopback listener, enforcing Policy and injecting host-side
// credentials from TokenSource without ever exposing real secrets to children.
type Proxy struct {
	mu               sync.RWMutex
	policy           Policy
	tokens           TokenSource
	logger           *slog.Logger
	client           *http.Client
	gitUpstream      *url.URL
	apiUpstream      *url.URL
	allowedHosts     map[string]struct{}
	allowHTTPTest    bool
	maxReceivePackSz int64
	leases           map[string]activeLease
	transportCloser  interface{ CloseIdleConnections() }
	closed           bool

	listener net.Listener
	server   *http.Server
	baseURL  string
}

// NewProxy starts a host-side loopback Git/GitHub capability proxy bound to
// 127.0.0.1:0.
func NewProxy(opts ProxyOptions) (*Proxy, error) {
	gitRaw := strings.TrimSpace(opts.GitUpstreamBaseURL)
	if gitRaw == "" {
		gitRaw = "https://github.com"
	}
	apiRaw := strings.TrimSpace(opts.APIUpstreamBaseURL)
	if apiRaw == "" {
		apiRaw = "https://api.github.com"
	}
	gitURL, err := url.Parse(gitRaw)
	if err != nil || gitURL.Host == "" {
		return nil, errors.New("invalid GitUpstreamBaseURL")
	}
	apiURL, err := url.Parse(apiRaw)
	if err != nil || apiURL.Host == "" {
		return nil, errors.New("invalid APIUpstreamBaseURL")
	}
	allowHTTPTest := opts.Transport != nil && (gitURL.Scheme == "http" || apiURL.Scheme == "http")
	if !allowHTTPTest && (gitURL.Scheme != "https" || apiURL.Scheme != "https") {
		return nil, errors.New("git gateway upstream URLs must use https")
	}

	allowedHosts := map[string]struct{}{
		strings.ToLower(gitURL.Host): {},
		strings.ToLower(apiURL.Host): {},
	}
	if opts.Transport == nil {
		// Pin default production upstream hosts strictly to GitHub.
		allowedHosts["github.com"] = struct{}{}
		allowedHosts["api.github.com"] = struct{}{}
	}

	transport := opts.Transport
	if transport == nil {
		transport = &http.Transport{
			Proxy:                 nil,
			DialContext:           netaddr.DialContext(netaddr.PolicyPublicOnly, 15*time.Second),
			ForceAttemptHTTP2:     true,
			MaxIdleConns:          16,
			IdleConnTimeout:       60 * time.Second,
			TLSHandshakeTimeout:   10 * time.Second,
			ResponseHeaderTimeout: 30 * time.Second,
		}
	}
	var transportCloser interface{ CloseIdleConnections() }
	if closer, ok := transport.(interface{ CloseIdleConnections() }); ok {
		transportCloser = closer
	}

	logger := opts.Logger
	if logger == nil {
		logger = slog.Default()
	}
	maxPack := opts.MaxReceivePackSize
	if maxPack <= 0 {
		maxPack = DefaultMaxReceivePackBytes
	}

	p := &Proxy{
		policy:           opts.Policy.Normalized(),
		tokens:           opts.Tokens,
		logger:           logger,
		gitUpstream:      gitURL,
		apiUpstream:      apiURL,
		allowedHosts:     allowedHosts,
		allowHTTPTest:    allowHTTPTest,
		maxReceivePackSz: maxPack,
		leases:           make(map[string]activeLease),
		transportCloser:  transportCloser,
	}
	p.client = &http.Client{
		Transport:     transport,
		CheckRedirect: p.checkRedirect,
	}

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, fmt.Errorf("listen loopback git gateway: %w", err)
	}
	if transportCloser != nil {
		airgap.RegisterTransport(transportCloser)
	}
	p.listener = ln
	p.baseURL = "http://" + ln.Addr().String()
	p.server = &http.Server{
		Handler:           http.HandlerFunc(p.serveHTTP),
		ReadHeaderTimeout: 15 * time.Second,
	}
	go func() {
		_ = p.server.Serve(ln)
	}()
	return p, nil
}

// BaseURL returns the loopback listener URL (http://127.0.0.1:<port>).
func (p *Proxy) BaseURL() string {
	if p == nil {
		return ""
	}
	return p.baseURL
}

// UpdatePolicy atomically replaces the active policy (re-normalized fail-closed).
func (p *Proxy) UpdatePolicy(policy Policy) {
	if p == nil {
		return
	}
	p.mu.Lock()
	p.policy = policy.Normalized()
	p.mu.Unlock()
}

// PolicySnapshot returns a copy of the currently normalized policy.
func (p *Proxy) PolicySnapshot() Policy {
	if p == nil {
		return Policy{}
	}
	p.mu.RLock()
	defer p.mu.RUnlock()
	return p.policy
}

// MintLease creates an ephemeral per-Operation capability lease (`lx_gitcap_*`).
func (p *Proxy) MintLease(spec OperationLeaseSpec) (Lease, error) {
	if p == nil {
		return Lease{}, ErrProxyClosed
	}
	raw := make([]byte, capabilityTokenRandBytes)
	if _, err := rand.Read(raw); err != nil {
		return Lease{}, fmt.Errorf("mint git gateway capability token: %w", err)
	}
	token := capabilityTokenPrefix + hex.EncodeToString(raw)
	leaseDir, globalConfig, authHeader, err := createLeaseFiles(token)
	if err != nil {
		return Lease{}, fmt.Errorf("create git gateway config: %w", err)
	}

	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		_ = os.RemoveAll(leaseDir)
		return Lease{}, ErrProxyClosed
	}
	if !p.policy.Enabled {
		_ = os.RemoveAll(leaseDir)
		return Lease{}, ErrPolicyDisabled
	}
	if len(p.leases) >= maxActiveLeases {
		_ = os.RemoveAll(leaseDir)
		return Lease{}, ErrLeaseLimitReached
	}
	p.leases[token] = activeLease{
		token:         token,
		operationID:   strings.TrimSpace(spec.OperationID),
		agentID:       strings.TrimSpace(spec.AgentID),
		readOnlySweep: spec.ReadOnlySweep,
		createdAt:     time.Now().UTC(),
		leaseDir:      leaseDir,
		globalConfig:  globalConfig,
		authHeader:    authHeader,
	}
	allowedCopy := append([]string(nil), p.policy.AllowedRepos...)

	var once sync.Once
	return Lease{
		CapabilityToken:  token,
		GitBaseURL:       p.baseURL + "/git",
		APIBaseURL:       p.baseURL + "/api",
		ReadOnlySweep:    spec.ReadOnlySweep,
		AllowedRepos:     allowedCopy,
		GlobalConfigPath: globalConfig,
		AuthHeaderPath:   authHeader,
		LeaseDir:         leaseDir,
		Release: func() {
			once.Do(func() {
				p.mu.Lock()
				lease := p.leases[token]
				delete(p.leases, token)
				p.mu.Unlock()
				_ = os.RemoveAll(lease.leaseDir)
			})
		},
	}, nil
}

// ActiveLeaseCount reports the number of currently active leases (for tests/metrics).
func (p *Proxy) ActiveLeaseCount() int {
	if p == nil {
		return 0
	}
	p.mu.RLock()
	defer p.mu.RUnlock()
	return len(p.leases)
}

// Close stops the loopback listener and immediately revokes all active leases.
func (p *Proxy) Close() error {
	if p == nil {
		return nil
	}
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return nil
	}
	p.closed = true
	leases := make([]activeLease, 0, len(p.leases))
	for _, lease := range p.leases {
		leases = append(leases, lease)
	}
	clear(p.leases)
	srv := p.server
	p.mu.Unlock()
	for _, lease := range leases {
		_ = os.RemoveAll(lease.leaseDir)
	}
	if p.client != nil {
		p.client.CloseIdleConnections()
	}
	if p.transportCloser != nil {
		airgap.UnregisterTransport(p.transportCloser)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	return srv.Shutdown(ctx)
}

func createLeaseFiles(token string) (leaseDir, globalConfig, authHeader string, err error) {
	leaseDir, err = os.MkdirTemp("", "linger-gitgw-*")
	if err != nil {
		return "", "", "", err
	}
	cleanup := func(e error) (string, string, string, error) {
		_ = os.RemoveAll(leaseDir)
		return "", "", "", e
	}
	//nolint:gosec // G302: owner-only directory requires execute bit (0o700) to traverse.
	if err := os.Chmod(leaseDir, 0o700); err != nil {
		return cleanup(err)
	}
	gitConfigDir := filepath.Join(leaseDir, "gitconfig")
	if err := os.Mkdir(gitConfigDir, 0o700); err != nil {
		return cleanup(err)
	}
	globalConfig = filepath.Join(gitConfigDir, "config")
	if err := os.WriteFile(globalConfig, nil, 0o600); err != nil {
		return cleanup(err)
	}
	if err := os.Chmod(globalConfig, 0o600); err != nil {
		return cleanup(err)
	}
	authHeader = filepath.Join(leaseDir, "auth-header")
	if err := os.WriteFile(authHeader, []byte("Authorization: Bearer "+token+"\n"), 0o600); err != nil {
		return cleanup(err)
	}
	if err := os.Chmod(authHeader, 0o600); err != nil {
		return cleanup(err)
	}
	return leaseDir, globalConfig, authHeader, nil
}

func (p *Proxy) authenticateRequest(r *http.Request) (activeLease, Policy, bool) {
	presented := extractPresentedCapabilityToken(r)
	if presented == "" {
		return activeLease{}, Policy{}, false
	}
	p.mu.RLock()
	defer p.mu.RUnlock()
	if p.closed || !p.policy.Enabled {
		return activeLease{}, Policy{}, false
	}
	// Constant-time scan over active leases to avoid timing side channels.
	var matched activeLease
	found := false
	for tok, lease := range p.leases {
		if len(tok) == len(presented) && subtle.ConstantTimeCompare([]byte(tok), []byte(presented)) == 1 {
			matched = lease
			found = true
		}
	}
	if !found {
		return activeLease{}, Policy{}, false
	}
	return matched, p.policy, true
}

func extractPresentedCapabilityToken(r *http.Request) string {
	auth := strings.TrimSpace(r.Header.Get("Authorization"))
	if auth == "" {
		return ""
	}
	scheme, creds, ok := strings.Cut(auth, " ")
	if !ok {
		return ""
	}
	switch strings.ToLower(strings.TrimSpace(scheme)) {
	case "bearer", "token":
		return strings.TrimSpace(creds)
	case "basic":
		decoded, err := base64.StdEncoding.DecodeString(strings.TrimSpace(creds))
		if err != nil {
			return ""
		}
		user, pass, ok := strings.Cut(string(decoded), ":")
		if !ok {
			return ""
		}
		if strings.HasPrefix(pass, capabilityTokenPrefix) {
			return pass
		}
		if strings.HasPrefix(user, capabilityTokenPrefix) {
			return user
		}
	}
	return ""
}

func (p *Proxy) serveHTTP(w http.ResponseWriter, r *http.Request) {
	if airgap.Enabled() {
		writeJSONError(w, http.StatusForbidden, "airgap_blocked", "air-gapped mode blocks the git gateway")
		return
	}
	lease, policy, ok := p.authenticateRequest(r)
	if !ok {
		writeJSONError(w, http.StatusUnauthorized, "unauthorized", "missing or revoked git gateway capability token")
		return
	}

	if r.URL.RawPath != "" && r.URL.RawPath != r.URL.EscapedPath() {
		p.auditDeny(lease, "gateway", r.Method, "", "invalid_path")
		writeJSONError(w, http.StatusForbidden, "invalid_path", "malformed request path encoding")
		return
	}
	rawPath := r.URL.EscapedPath()
	switch {
	case strings.HasPrefix(rawPath, "/git/"):
		p.handleGitSmartHTTP(w, r, lease, policy, strings.TrimPrefix(rawPath, "/git/"))
	case strings.HasPrefix(rawPath, "/api/"):
		p.handleGitHubAPI(w, r, lease, policy, strings.TrimPrefix(rawPath, "/api"))
	default:
		writeJSONError(w, http.StatusForbidden, "route_denied", "unsupported git gateway namespace")
	}
}

func (p *Proxy) handleGitSmartHTTP(w http.ResponseWriter, r *http.Request, lease activeLease, policy Policy, restEscaped string) {
	repo, subPath, err := parseGitSmartHTTPPath(restEscaped, policy)
	if err != nil {
		p.auditDeny(lease, "git", r.Method, "", policyErrCode(err))
		writePolicyError(w, err)
		return
	}

	var bodyBytes []byte
	var upstreamQuery string
	var gitService string
	stripContentEncoding := false
	switch {
	case r.Method == http.MethodGet && subPath == "info/refs":
		service, canonicalQuery, qErr := validateGitInfoRefsQuery(r.URL.RawQuery, lease.readOnlySweep)
		if qErr != nil {
			p.auditDeny(lease, "git", r.Method, repo, policyErrCode(qErr))
			writePolicyError(w, qErr)
			return
		}
		gitService = service
		upstreamQuery = canonicalQuery
	case r.Method == http.MethodPost && subPath == "git-upload-pack":
		if r.URL.RawQuery != "" {
			p.auditDeny(lease, "git", r.Method, repo, "invalid_git_query")
			writeJSONError(w, http.StatusForbidden, "invalid_git_query", "query parameters are forbidden on git-upload-pack")
			return
		}
		// Read-only pack negotiation; stream bounded body upstream.
		var readErr error
		bodyBytes, readErr = readBoundedBody(r.Body, p.maxReceivePackSz)
		if readErr != nil {
			writeJSONError(w, http.StatusRequestEntityTooLarge, "payload_too_large", readErr.Error())
			return
		}
	case r.Method == http.MethodPost && subPath == "git-receive-pack":
		if r.URL.RawQuery != "" {
			p.auditDeny(lease, "git", r.Method, repo, "invalid_git_query")
			writeJSONError(w, http.StatusForbidden, "invalid_git_query", "query parameters are forbidden on git-receive-pack")
			return
		}
		if lease.readOnlySweep {
			p.auditDeny(lease, "git", r.Method, repo, "read_only_sweep")
			writeJSONError(w, http.StatusForbidden, "read_only_sweep", "git-receive-pack is forbidden in read_only_sweep mode")
			return
		}
		if encVals := r.Header.Values("Content-Encoding"); len(encVals) > 1 {
			p.auditDeny(lease, "git", r.Method, repo, "ambiguous_content_encoding")
			writeJSONError(w, http.StatusForbidden, "ambiguous_content_encoding", "multiple Content-Encoding headers are forbidden")
			return
		}
		var readErr error
		bodyBytes, readErr = readBoundedBody(r.Body, p.maxReceivePackSz)
		if readErr != nil {
			writeJSONError(w, http.StatusRequestEntityTooLarge, "payload_too_large", readErr.Error())
			return
		}
		parsed, inspectErr := InspectReceivePackBody(bodyBytes, r.Header.Get("Content-Encoding"), policy, lease.readOnlySweep, p.maxReceivePackSz)
		if inspectErr != nil {
			p.auditDeny(lease, "git", r.Method, repo, policyErrCode(inspectErr))
			writePolicyError(w, inspectErr)
			return
		}
		// Forward the exact verified decompressed payload and strip Content-Encoding
		// so upstream can never observe a different decoding than the proxy inspected.
		bodyBytes = parsed.PlainPayload
		stripContentEncoding = true
	default:
		p.auditDeny(lease, "git", r.Method, repo, "git_route_denied")
		writeJSONError(w, http.StatusForbidden, "git_route_denied", "git route or method is not allowlisted")
		return
	}

	upstreamPath := "/" + repo + ".git/" + subPath
	scope := redirectScope{
		surface:        "git",
		authorizedRepo: repo,
		authorizedPath: upstreamPath,
		expectedMethod: r.Method,
		readOnlySweep:  lease.readOnlySweep,
		upstreamBase:   p.gitUpstream,
		gitSubPath:     subPath,
		gitService:     gitService,
	}
	p.forwardUpstream(w, r, lease, repo, scope, p.gitUpstream, upstreamPath, upstreamQuery, bodyBytes, true, stripContentEncoding)
}

func (p *Proxy) handleGitHubAPI(w http.ResponseWriter, r *http.Request, lease activeLease, policy Policy, apiPathEscaped string) {
	repo, cleanPath, err := policy.CheckAPIRoute(r.Method, apiPathEscaped, lease.readOnlySweep)
	if err != nil {
		p.auditDeny(lease, "api", r.Method, "", policyErrCode(err))
		writePolicyError(w, err)
		return
	}

	var bodyBytes []byte
	if r.Method == http.MethodPost {
		var readErr error
		bodyBytes, readErr = readBoundedBody(r.Body, maxAPIWriteBodyBytes)
		if readErr != nil {
			writeJSONError(w, http.StatusRequestEntityTooLarge, "payload_too_large", readErr.Error())
			return
		}
		// Use the exact normalized path returned by CheckAPIRoute for both
		// policy enforcement and upstream forwarding (eliminating double-slash bypasses).
		if strings.EqualFold(cleanPath, "/repos/"+repo+"/pulls") {
			if prErr := validateCreatePRBody(bodyBytes, repo, policy); prErr != nil {
				p.auditDeny(lease, "api", r.Method, repo, policyErrCode(prErr))
				writePolicyError(w, prErr)
				return
			}
		}
	}

	scope := redirectScope{
		surface:        "api",
		authorizedRepo: repo,
		authorizedPath: cleanPath,
		expectedMethod: r.Method,
		readOnlySweep:  lease.readOnlySweep,
		upstreamBase:   p.apiUpstream,
	}
	p.forwardUpstream(w, r, lease, repo, scope, p.apiUpstream, cleanPath, r.URL.RawQuery, bodyBytes, false, false)
}

func validateCreatePRBody(body []byte, repo string, policy Policy) error {
	if err := rejectCaseInsensitiveDuplicateJSONKeys(body); err != nil {
		return &PolicyError{Code: "invalid_pr_payload", Message: "malformed pull request JSON payload"}
	}
	var rawFields map[string]json.RawMessage
	if err := json.Unmarshal(body, &rawFields); err != nil || rawFields == nil {
		return &PolicyError{Code: "invalid_pr_payload", Message: "malformed pull request JSON payload"}
	}
	fields := make(map[string]json.RawMessage, len(rawFields))
	for k, v := range rawFields {
		fields[strings.ToLower(k)] = v
	}

	for _, forbiddenField := range []string{"source_repo", "base_repo", "repository", "fork_repo", "target_repo"} {
		if raw, present := fields[forbiddenField]; present && !bytes.Equal(bytes.TrimSpace(raw), []byte("null")) {
			return &PolicyError{Code: "cross_repo_pr_field_denied", Message: "cross-repository pull request fields are forbidden"}
		}
	}

	if rawHeadRepo, present := fields["head_repo"]; present && !bytes.Equal(bytes.TrimSpace(rawHeadRepo), []byte("null")) {
		var headRepo string
		if err := json.Unmarshal(rawHeadRepo, &headRepo); err != nil {
			return &PolicyError{Code: "invalid_pr_payload", Message: "pull request head_repo must be a string"}
		}
		if headRepo == "" || strings.TrimSpace(headRepo) != headRepo ||
			strings.ContainsAny(headRepo, " \t\r\n\x00:") ||
			strings.HasSuffix(strings.ToLower(headRepo), ".git") {
			return &PolicyError{Code: "invalid_pr_payload", Message: "invalid pull request head_repo identifier"}
		}
		canonicalHeadRepo, err := policy.CheckRepo(headRepo)
		if err != nil {
			return err
		}
		if !strings.EqualFold(canonicalHeadRepo, repo) {
			return &PolicyError{Code: "cross_owner_head_denied", Message: "cross-repository pull request head_repo is forbidden"}
		}
	}

	var head, base string
	if raw, ok := fields["head"]; ok {
		if err := json.Unmarshal(raw, &head); err != nil {
			return &PolicyError{Code: "invalid_pr_payload", Message: "pull request head and base must be strings"}
		}
	}
	if raw, ok := fields["base"]; ok {
		if err := json.Unmarshal(raw, &base); err != nil {
			return &PolicyError{Code: "invalid_pr_payload", Message: "pull request head and base must be strings"}
		}
	}
	if head == "" || base == "" || strings.TrimSpace(head) != head || strings.TrimSpace(base) != base {
		return &PolicyError{Code: "invalid_pr_payload", Message: "pull request head and base are required"}
	}
	if strings.Contains(base, ":") {
		return &PolicyError{Code: "invalid_pr_payload", Message: "pull request base must not include a repository owner prefix"}
	}
	baseRef := base
	if !strings.HasPrefix(baseRef, "refs/") {
		baseRef = "refs/heads/" + baseRef
	}
	if !isValidGitRefName(baseRef) {
		return &PolicyError{Code: "invalid_pr_payload", Message: "invalid pull request base ref name"}
	}

	// Reject cross-owner fork PR heads and require head ref to match AllowedPushRefGlobs.
	repoOwner, _, _ := strings.Cut(repo, "/")
	headRef := head
	if headOwner, branch, ok := strings.Cut(head, ":"); ok {
		if strings.TrimSpace(headOwner) != headOwner || !strings.EqualFold(headOwner, repoOwner) {
			return &PolicyError{Code: "cross_owner_head_denied", Message: "cross-owner fork pull request heads are forbidden"}
		}
		if branch == "" || strings.TrimSpace(branch) != branch {
			return &PolicyError{Code: "invalid_pr_payload", Message: "pull request head branch is empty or malformed"}
		}
		headRef = branch
	}
	if headRef == "" {
		return &PolicyError{Code: "invalid_pr_payload", Message: "pull request head branch is empty"}
	}
	if !strings.HasPrefix(headRef, "refs/") {
		headRef = "refs/heads/" + headRef
	}
	if !isValidGitRefName(headRef) {
		return &PolicyError{Code: "invalid_pr_payload", Message: "invalid pull request head ref name"}
	}
	for _, prot := range policy.ProtectedRefs {
		if matchRefPattern(prot, headRef) {
			return &PolicyError{Code: "protected_head_denied", Message: "cannot create pull request from a protected branch"}
		}
	}
	allowed := false
	for _, glob := range policy.AllowedPushRefGlobs {
		if matchRefPattern(glob, headRef) {
			allowed = true
			break
		}
	}
	if !allowed {
		return &PolicyError{Code: "head_ref_not_allowlisted", Message: fmt.Sprintf("pull request head ref %q is not allowlisted", headRef)}
	}
	return nil
}

// rejectCaseInsensitiveDuplicateJSONKeys prevents encoding/json's
// case-insensitive struct field matching from letting a duplicate key choose
// an unexpected policy value.
func rejectCaseInsensitiveDuplicateJSONKeys(body []byte) error {
	dec := json.NewDecoder(bytes.NewReader(body))
	var scan func() error
	scan = func() error {
		tok, err := dec.Token()
		if err != nil {
			return err
		}
		delim, isDelim := tok.(json.Delim)
		if !isDelim {
			return nil
		}
		switch delim {
		case '{':
			seen := make(map[string]struct{})
			for dec.More() {
				key, err := dec.Token()
				if err != nil {
					return err
				}
				name, ok := key.(string)
				if !ok {
					return errors.New("object key is not a string")
				}
				lower := strings.ToLower(name)
				if _, exists := seen[lower]; exists {
					return fmt.Errorf("duplicate JSON key %q", name)
				}
				seen[lower] = struct{}{}
				if err := scan(); err != nil {
					return err
				}
			}
			_, err = dec.Token()
			return err
		case '[':
			for dec.More() {
				if err := scan(); err != nil {
					return err
				}
			}
			_, err = dec.Token()
			return err
		default:
			return nil
		}
	}
	if err := scan(); err != nil {
		return err
	}
	var extra any
	if err := dec.Decode(&extra); err != io.EOF {
		if err == nil {
			return errors.New("multiple JSON values")
		}
		return err
	}
	return nil
}

func (p *Proxy) forwardUpstream(
	w http.ResponseWriter,
	orig *http.Request,
	lease activeLease,
	repo string,
	scope redirectScope,
	upstreamBase *url.URL,
	upstreamPath string,
	rawQuery string,
	bodyBytes []byte,
	useGitBasicAuth bool,
	stripContentEncoding bool,
) {
	realToken := ""
	if p.tokens != nil {
		tok, err := p.tokens.Token(orig.Context(), repo)
		if err != nil {
			p.auditDeny(lease, "upstream", orig.Method, repo, "token_unavailable")
			writeJSONError(w, http.StatusBadGateway, "token_unavailable", "host git gateway credential is unavailable")
			return
		}
		realToken = tok
	}

	target := *upstreamBase
	rawPath := strings.TrimSuffix(upstreamBase.Path, "/") + upstreamPath
	// upstreamPath was validated from EscapedPath. Validate that escaped path
	// once, then preserve its escapes while constructing the request URL so
	// literal percent signs, spaces, and UTF-8 are not encoded twice.
	if _, err := decodeSafePathSegments(rawPath); err != nil {
		writeJSONError(w, http.StatusBadGateway, "upstream_request_error", "unsafe upstream request path")
		return
	}
	decodedPath, err := url.PathUnescape(rawPath)
	if err != nil {
		writeJSONError(w, http.StatusBadGateway, "upstream_request_error", "unsafe upstream request path")
		return
	}
	target.Path = decodedPath
	target.RawPath = rawPath
	target.RawQuery = rawQuery
	if airgap.Enabled() {
		writeJSONError(w, http.StatusForbidden, "airgap_blocked", "air-gapped mode blocks the git gateway")
		return
	}

	var bodyReader io.Reader
	if len(bodyBytes) > 0 {
		bodyReader = bytes.NewReader(bodyBytes)
	}
	reqCtx := withRedirectScope(orig.Context(), scope)
	upReq, err := http.NewRequestWithContext(reqCtx, orig.Method, target.String(), bodyReader)
	if err != nil {
		writeJSONError(w, http.StatusBadGateway, "upstream_request_error", "failed to build upstream request")
		return
	}
	copySafeRequestHeaders(upReq.Header, orig.Header, stripContentEncoding)
	if realToken != "" {
		if useGitBasicAuth {
			basic := base64.StdEncoding.EncodeToString([]byte("x-access-token:" + realToken))
			upReq.Header.Set("Authorization", "Basic "+basic)
		} else {
			upReq.Header.Set("Authorization", "Bearer "+realToken)
		}
	}
	if upReq.Header.Get("User-Agent") == "" {
		upReq.Header.Set("User-Agent", "LingerX-GitGateway/1")
	}

	resp, err := p.client.Do(upReq)
	if err != nil {
		var pe *PolicyError
		if errors.As(err, &pe) {
			p.auditDeny(lease, scope.surface, orig.Method, repo, pe.Code)
			writePolicyError(w, pe)
			return
		}
		sanitized := ScrubToken(err.Error(), realToken)
		p.logger.Warn("gitgateway.upstream_error",
			"operation_id", lease.operationID,
			"agent_id", lease.agentID,
			"repo", repo,
			"method", orig.Method,
			"error", sanitized,
		)
		writeJSONError(w, http.StatusBadGateway, "upstream_unavailable", "upstream git request failed")
		return
	}
	// http.Client.Do already closes resp.Body when CheckRedirect returns a non-nil error.
	defer resp.Body.Close()

	copySafeResponseHeaders(w.Header(), resp.Header, realToken)
	if resp.StatusCode >= 300 && realToken != "" {
		w.Header().Del("Content-Length")
	}
	w.WriteHeader(resp.StatusCode)

	if realToken == "" {
		if _, err := io.Copy(w, resp.Body); err != nil {
			p.logger.Warn("gitgateway.response_copy_error", "error", ScrubToken(err.Error(), realToken))
		}
	} else if resp.StatusCode >= 300 {
		// Scrub accidental upstream error or redirect echoes before writing back to child.
		errBody, _ := io.ReadAll(io.LimitReader(resp.Body, 256<<10))
		if _, err := io.WriteString(w, ScrubToken(string(errBody), realToken)); err != nil {
			p.logger.Warn("gitgateway.response_copy_error", "error", ScrubToken(err.Error(), realToken))
		}
	} else {
		if _, err := io.Copy(w, resp.Body); err != nil {
			p.logger.Warn("gitgateway.response_copy_error", "error", ScrubToken(err.Error(), realToken))
		}
	}

	p.logger.Info("gitgateway.request_proxied",
		"operation_id", lease.operationID,
		"agent_id", lease.agentID,
		"repo", repo,
		"method", orig.Method,
		"status", resp.StatusCode,
		"read_only_sweep", lease.readOnlySweep,
	)
}

func (p *Proxy) auditDeny(lease activeLease, surface, method, repo, code string) {
	p.logger.Warn("gitgateway.request_denied",
		"operation_id", lease.operationID,
		"agent_id", lease.agentID,
		"surface", surface,
		"method", method,
		"repo", repo,
		"code", code,
		"read_only_sweep", lease.readOnlySweep,
	)
}

func copySafeRequestHeaders(dst, src http.Header, stripContentEncoding bool) {
	for _, key := range []string{
		"Accept",
		"Content-Type",
		"Content-Encoding",
		"Git-Protocol",
		"X-GitHub-Api-Version",
		"If-None-Match",
		"If-Modified-Since",
	} {
		if stripContentEncoding && key == "Content-Encoding" {
			continue
		}
		if vals := src.Values(key); len(vals) > 0 {
			for _, v := range vals {
				dst.Add(key, v)
			}
		}
	}
}

func copySafeResponseHeaders(dst, src http.Header, realToken string) {
	for k, vals := range src {
		lower := strings.ToLower(k)
		switch lower {
		case "set-cookie", "www-authenticate", "authorization", "proxy-authenticate", "connection", "keep-alive", "transfer-encoding", "upgrade":
			continue
		}
		for _, v := range vals {
			dst.Add(k, ScrubToken(v, realToken))
		}
	}
}

func readBoundedBody(r io.Reader, limit int64) ([]byte, error) {
	if r == nil {
		return nil, nil
	}
	data, err := io.ReadAll(io.LimitReader(r, limit+1))
	if err != nil {
		return nil, errors.New("failed to read request body")
	}
	if int64(len(data)) > limit {
		return nil, errors.New("request body exceeds maximum allowed size")
	}
	return data, nil
}

func policyErrCode(err error) string {
	var pe *PolicyError
	if errors.As(err, &pe) {
		return pe.Code
	}
	return "policy_denied"
}

func writePolicyError(w http.ResponseWriter, err error) {
	var pe *PolicyError
	if errors.As(err, &pe) {
		writeJSONError(w, http.StatusForbidden, pe.Code, pe.Message)
		return
	}
	writeJSONError(w, http.StatusForbidden, "policy_denied", "request denied by git gateway policy")
}

func writeJSONError(w http.ResponseWriter, status int, code, message string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]string{
		"error":   code,
		"message": message,
	})
}

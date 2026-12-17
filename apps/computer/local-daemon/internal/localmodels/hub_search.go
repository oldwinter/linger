package localmodels

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"math"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/netguard"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/netaddr"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

const (
	// CustomHubSearchSchema is the document id for in-process community hub search.
	CustomHubSearchSchema = "localmodels.library-custom-search/v1"

	// HubFitFitsComfortably indicates estimated weights + KV/runtime overhead
	// stay comfortably within 80% of the host's safe memory redline (for example
	// <= ~12.4 GiB on a 24 GiB Apple Silicon Mac).
	HubFitFitsComfortably = "fits_comfortably"
	// HubFitTightFit indicates estimated footprint fits under the host's safe
	// memory redline (<= 15.5 GiB on a 24 GiB Mac) with tighter headroom for
	// concurrent requests or multimodal bursts.
	HubFitTightFit = "tight_fit"
	// HubFitExceedsBudget indicates estimated footprint exceeds the host's safe
	// memory redline and risks Swap thrashing or Metal OOM.
	HubFitExceedsBudget = "exceeds_budget"
	// HubFitUnknown indicates parameter count could not be inferred from hub
	// metadata to estimate memory fit.
	HubFitUnknown = "unknown"

	defaultHubSearchLimit = 20
	maxHubSearchLimit     = 50
	maxHubDecodedItems    = 512
	hubSearchTimeout      = 6 * time.Second
	maxHubSearchBody      = 1 << 20
	maxHubSearchTags      = 32
	maxHubRedirects       = 5
	hubSearchUserAgent    = "linger-computer-daemon"

	huggingFaceAPI    = "https://huggingface.co"
	huggingFaceMirror = "https://hf-mirror.com"
	modelScopeAPI     = "https://modelscope.cn"
)

var (
	hubMoEParamPattern       = regexp.MustCompile(`(?i)(?:^|[^a-z0-9])(\d+)x(\d+(?:\.\d+)?)\s*b(?:$|[^a-z0-9])`)
	hubParamCountPattern     = regexp.MustCompile(`(?i)(?:^|[^a-z0-9])(\d+(?:\.\d+)?)\s*b(?:$|[^a-z0-9])`)
	errHubDialPrivateBlocked = errors.New("hub dial to a private address is not allowed")
)

// CustomHubSearchRequest is an in-memory hub search. Tokens are never logged
// or written to disk.
type CustomHubSearchRequest struct {
	Hub    string
	Query  string
	Format string
	Limit  int
	// HuggingFaceToken and ModelScopeToken are transient read-only credentials.
	HuggingFaceToken string
	ModelScopeToken  string
	// Region is cn or global. Empty or "auto" consults Env["SIMPLEX_REGION"],
	// then Linger's installer region cache (from RegionFile or
	// InstallerRegionFile(Env["LINGER_LOCALMODELS_STATE"])) plus any legacy
	// runtime/region.json user preference, defaulting to global.
	Region string
	// RegionFile is Linger's <home>/installer/region.json consulted when Region
	// and Env["SIMPLEX_REGION"] are unset or "auto".
	RegionFile string
	// LegacyRegionFile is an optional legacy <home>/runtime/region.json checked
	// only for a method:user preference.
	LegacyRegionFile string
	// HFEndpoint is the Hugging Face API origin. Callers copy HF_ENDPOINT here;
	// this package does not read that variable itself.
	HFEndpoint string
	// Env supplies SIMPLEX_REGION, proxy settings, and optional absolute
	// LINGER_LOCALMODELS_STATE when Region or RegionFile is empty.
	Env map[string]string
	// Platform and Arch override the host for compatibility tagging.
	Platform string
	Arch     string
	// TotalMemoryBytes overrides the host's unified/system memory in bytes for
	// model fit grading. When zero on Apple Silicon without a cross-platform
	// override, SearchCustomHub auto-detects unified memory without Python.
	TotalMemoryBytes uint64
	// MetalWorkingSetBytes optionally bounds Apple Silicon Metal working set
	// size in bytes for model fit grading.
	MetalWorkingSetBytes uint64
	// OMLXAvailable hints that a local oMLX engine is configured or running on
	// this host, elevating MLX/oMLX compatibility metadata and ranking priority.
	OMLXAvailable bool
	// HuggingFaceAPIBase and ModelScopeAPIBase override origins for tests.
	HuggingFaceAPIBase string
	ModelScopeAPIBase  string

	// roundTripper replaces the netguard client in same-package tests.
	roundTripper http.RoundTripper
}

// HubSearchMemoryBudget records the host memory budget used to grade custom
// hub search candidates (such as the 15.5 GiB safe redline on 24 GiB Macs).
type HubSearchMemoryBudget struct {
	TotalBytes           uint64 `json:"total_bytes"`
	MetalWorkingSetBytes uint64 `json:"metal_working_set_bytes,omitempty"`
	SystemReserveBytes   uint64 `json:"system_reserve_bytes"`
	SafeBudgetBytes      uint64 `json:"safe_budget_bytes"`
	ComfortableBytes     uint64 `json:"comfortable_bytes"`
	Constrained24GB      bool   `json:"constrained_24gb"`
}

// CustomHubSearchResponse is a normalized, ranked hub search result.
type CustomHubSearchResponse struct {
	Schema           string                   `json:"schema"`
	OK               bool                     `json:"ok"`
	Query            string                   `json:"query"`
	Hub              string                   `json:"hub"`
	Format           string                   `json:"format"`
	Platform         string                   `json:"platform"`
	Arch             string                   `json:"arch"`
	SupportedFormats []string                 `json:"supported_formats"`
	MemoryBudget     *HubSearchMemoryBudget   `json:"memory_budget,omitempty"`
	Results          []CustomHubSearchResult  `json:"results"`
	Warnings         []CustomHubSearchWarning `json:"warnings"`
}

// CustomHubSearchResult is one normalized repository.
type CustomHubSearchResult struct {
	Hub                  string   `json:"hub"`
	RepoID               string   `json:"repo_id"`
	URL                  string   `json:"url"`
	Title                string   `json:"title"`
	Owner                string   `json:"owner"`
	Format               string   `json:"format"`
	Family               string   `json:"family,omitempty"`
	Compatible           bool     `json:"compatible"`
	CompatibleEngines    []string `json:"compatible_engines,omitempty"`
	PreferredEngine      string   `json:"preferred_engine,omitempty"`
	Quantization         string   `json:"quantization,omitempty"`
	EstimatedMemoryBytes uint64   `json:"estimated_memory_bytes,omitempty"`
	Fit                  string   `json:"fit,omitempty"`
	Gated                bool     `json:"gated"`
	Downloads            int64    `json:"downloads"`
	Likes                int64    `json:"likes"`
	UpdatedAt            string   `json:"updated_at,omitempty"`
	Tags                 []string `json:"tags,omitempty"`
	License              string   `json:"license,omitempty"`
	IncompatibilityCode  string   `json:"incompatibility_code,omitempty"`
}

// CustomHubSearchWarning names a hub that degraded without failing the search.
type CustomHubSearchWarning struct {
	Hub    string `json:"hub"`
	Code   string `json:"code"`
	Detail string `json:"detail"`
}

// HubSearchError is a scrubbed search failure. Message never contains tokens.
type HubSearchError struct {
	Code    string
	Message string
}

// Error returns the scrubbed failure text.
func (e *HubSearchError) Error() string {
	if e == nil {
		return ""
	}
	if e.Message == "" {
		return e.Code
	}
	return e.Message
}

type hubSearchOutcome struct {
	results  []CustomHubSearchResult
	warnings []CustomHubSearchWarning
	reached  bool
}

// SearchCustomHub queries Hugging Face and ModelScope in process. hub "all"
// runs both searches concurrently. A partial outage returns results and
// Warnings with a nil error so one unreachable hub does not block the other.
func SearchCustomHub(ctx context.Context, req CustomHubSearchRequest) (CustomHubSearchResponse, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	platform, arch := searchPlatform(req)
	memoryBudget := resolveHubMemoryBudget(req, platform, arch)
	response := CustomHubSearchResponse{
		Schema:           CustomHubSearchSchema,
		Query:            strings.TrimSpace(req.Query),
		Hub:              strings.ToLower(strings.TrimSpace(req.Hub)),
		Format:           strings.ToLower(strings.TrimSpace(req.Format)),
		Platform:         platform,
		Arch:             arch,
		SupportedFormats: supportedHubFormats(platform, arch),
		MemoryBudget:     memoryBudget,
		Results:          []CustomHubSearchResult{},
		Warnings:         []CustomHubSearchWarning{},
	}
	if response.Hub == "" {
		response.Hub = "all"
	}
	if response.Format == "" {
		response.Format = "auto"
	}
	if err := ctx.Err(); err != nil {
		return response, err
	}
	if !validHubChoice(response.Hub) {
		return response, &HubSearchError{Code: "invalid_request", Message: "hub must be all, huggingface, or modelscope"}
	}
	if !validFormatChoice(response.Format) {
		return response, &HubSearchError{Code: "invalid_request", Message: "format must be auto, compatible, gguf, mlx, omlx, or all"}
	}
	limit := clampHubSearchLimit(req.Limit)
	tokens := []string{req.HuggingFaceToken, req.ModelScopeToken}
	region := resolveSearchRegion(req)
	targets := hubTargets(response.Hub, region)
	client := newHubSearchClient(req, targets, hubSearchTimeout)
	defer client.CloseIdleConnections()

	outcomes := make([]hubSearchOutcome, len(targets))
	var wg sync.WaitGroup
	for i, target := range targets {
		wg.Add(1)
		go func(i int, target string) {
			defer wg.Done()
			hubCtx, cancel := context.WithTimeout(ctx, hubSearchTimeout)
			defer cancel()
			outcomes[i] = searchOneHub(hubCtx, client, req, response, target, region, limit, tokens)
		}(i, target)
	}
	wg.Wait()

	reachedAny := false
	merged := make([]CustomHubSearchResult, 0)
	for _, outcome := range outcomes {
		merged = append(merged, outcome.results...)
		response.Warnings = append(response.Warnings, outcome.warnings...)
		reachedAny = reachedAny || outcome.reached
	}
	filtered := filterHubResults(merged, response.Format, response.SupportedFormats)
	ranked := rankHubResults(filtered, limit, platform, arch, response.Format, req.OMLXAvailable)
	response.Results = ranked
	response.OK = reachedAny
	if !reachedAny {
		detail := "all requested hubs are unreachable"
		errCode := "hub_unreachable"
		if len(response.Warnings) > 0 {
			parts := make([]string, 0, len(response.Warnings))
			allPrivateBlocked := true
			allTimeout := true
			anyAirgapBlocked := false
			for _, warning := range response.Warnings {
				if warning.Detail != "" {
					parts = append(parts, warning.Hub+": "+warning.Detail)
				}
				switch warning.Code {
				case "HUB_AIRGAP_BLOCKED":
					anyAirgapBlocked = true
					allPrivateBlocked = false
					allTimeout = false
				case "HUB_PRIVATE_ADDRESS_BLOCKED":
					allTimeout = false
				case "HUB_TIMEOUT":
					allPrivateBlocked = false
				default:
					allPrivateBlocked = false
					allTimeout = false
				}
			}
			if len(parts) > 0 {
				detail = strings.Join(parts, "; ")
			}
			switch {
			case anyAirgapBlocked:
				errCode = "hub_airgap_blocked"
			case allPrivateBlocked:
				errCode = "hub_private_address_blocked"
			case allTimeout:
				errCode = "hub_timeout"
			}
		}
		return response, &HubSearchError{Code: errCode, Message: scrubHubText(detail, tokens...)}
	}
	return response, nil
}

func searchOneHub(ctx context.Context, client *http.Client, req CustomHubSearchRequest, response CustomHubSearchResponse, hub, region string, limit int, tokens []string) hubSearchOutcome {
	endpoints := hubEndpoints(req, hub, region)
	if len(endpoints) == 0 {
		return hubFailure(hub, "HUB_UNREACHABLE", "no hub endpoint configured", tokens, false)
	}
	var lastErr error
	var lastDetail string
	share := attemptBudget(ctx, len(endpoints))
	for idx, endpoint := range endpoints {
		if err := validateHubEndpoint(endpoint, loopbackTestBase(req, endpoint)); err != nil {
			lastErr = err
			lastDetail = err.Error()
			continue
		}
		call, err := buildHubCall(endpoint, hub, response.Query, response.Format, response.Platform, response.Arch, limit)
		if err != nil {
			lastErr = err
			lastDetail = err.Error()
			continue
		}
		token := tokenForHubRequest(hub, call.rawURL, req, response.Hub != "all")
		attemptCtx, cancel := context.WithTimeout(ctx, share)
		body, status, err := hubDo(attemptCtx, client, call.method, call.rawURL, token, call.body)
		cancel()
		if err != nil {
			lastErr = err
			lastDetail = err.Error()
			if errors.Is(err, errHubResponseTooLarge) {
				return hubFailure(hub, "RESPONSE_TOO_LARGE", "hub response exceeded the size cap", tokens, true)
			}
			continue
		}
		if status == http.StatusTooManyRequests {
			return hubFailure(hub, "RATE_LIMITED", scrubHubText(string(body), tokens...), tokens, true)
		}
		if status >= 400 && status < 500 {
			return hubFailure(hub, "HUB_SCHEMA_DRIFT", scrubHubText(string(body), tokens...), tokens, true)
		}
		if status < 200 || status >= 300 {
			lastDetail = "hub returned HTTP " + strconv.Itoa(status) + " " + scrubHubText(string(body), tokens...)
			continue
		}
		results, ok := decodeHubSearch(hub, body, response.SupportedFormats, response.MemoryBudget)
		if !ok {
			return hubFailure(hub, "HUB_SCHEMA_DRIFT", "unexpected hub search response shape", tokens, true)
		}
		outcome := hubSearchOutcome{results: results, reached: true}
		if idx > 0 {
			outcome.warnings = append(outcome.warnings, CustomHubSearchWarning{
				Hub:    hub,
				Code:   "HUB_FALLBACK",
				Detail: scrubHubText("fell back to "+endpointHost(endpoint)+" after "+endpointHost(endpoints[0])+" was unreachable", tokens...),
			})
		}
		return outcome
	}
	code := "HUB_UNREACHABLE"
	switch {
	case errors.Is(lastErr, airgap.ErrBlocked):
		code = "HUB_AIRGAP_BLOCKED"
	case errors.Is(lastErr, errHubDialPrivateBlocked) || errors.Is(lastErr, netguard.ErrDisallowedIP) || errors.Is(lastErr, netguard.ErrMetadataHost):
		code = "HUB_PRIVATE_ADDRESS_BLOCKED"
	case ctx.Err() != nil || isTimeoutError(lastErr):
		code = "HUB_TIMEOUT"
	}
	if lastDetail == "" {
		lastDetail = hub + " search failed"
	}
	return hubFailure(hub, code, lastDetail, tokens, false)
}

func hubFailure(hub, code, detail string, tokens []string, reached bool) hubSearchOutcome {
	return hubSearchOutcome{
		warnings: []CustomHubSearchWarning{{
			Hub:    hub,
			Code:   code,
			Detail: clip(scrubHubText(detail, tokens...), 300),
		}},
		reached: reached,
	}
}

func attemptBudget(ctx context.Context, attempts int) time.Duration {
	if attempts < 1 {
		attempts = 1
	}
	budget := hubSearchTimeout
	if deadline, ok := ctx.Deadline(); ok {
		if remaining := time.Until(deadline); remaining > 0 && remaining < budget {
			budget = remaining
		}
	}
	share := budget / time.Duration(attempts)
	if share < time.Millisecond {
		return time.Millisecond
	}
	return share
}

func newHubSearchClient(req CustomHubSearchRequest, targets []string, timeout time.Duration) *http.Client {
	if req.roundTripper != nil {
		return &http.Client{
			Transport:     req.roundTripper,
			Timeout:       timeout,
			CheckRedirect: hubCheckRedirect,
		}
	}
	loopbackOnly := hubBasesAreLoopback(req, targets)
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = nil
	transport.ResponseHeaderTimeout = timeout
	transport.TLSHandshakeTimeout = min(timeout, 5*time.Second)
	if loopbackOnly {
		transport.DialContext = dialDirectLoopbackWithTimeout(timeout)
	} else {
		transport.DialContext = publicHubDialContext(timeout)
	}
	return guardLocalModelsPublicClient(&http.Client{
		Transport:     transport,
		Timeout:       timeout,
		CheckRedirect: hubCheckRedirect,
	}, transport, !loopbackOnly, "model", "model_download")
}

func hubCheckRedirect(req *http.Request, via []*http.Request) error {
	if len(via) >= maxHubRedirects {
		return errors.New("hub redirect limit exceeded")
	}
	if req == nil || req.URL == nil || len(via) == 0 || via[0] == nil || via[0].URL == nil || via[len(via)-1] == nil || via[len(via)-1].URL == nil {
		return errors.New("hub redirect is missing its original request")
	}
	original := via[0].URL
	// Go re-copies Authorization from the first request on later hops when the
	// destination hostname is the original domain or a subdomain. Strip whenever
	// any hop, including this one, has left that original origin.
	leftOrigin := !sameHubOrigin(original, req.URL)
	for _, hop := range via {
		if hop == nil || hop.URL == nil || !sameHubOrigin(original, hop.URL) {
			leftOrigin = true
			break
		}
	}
	if leftOrigin {
		req.Header.Del("Authorization")
		req.Header.Del("Proxy-Authorization")
		req.Header.Del("Cookie")
	}
	if err := validateHubRedirect(req.URL, original); err != nil {
		return err
	}
	return nil
}

type hubDialDeps struct {
	lookupNetIP   func(ctx context.Context, network, host string) ([]netip.Addr, error)
	hasTUNFakeIP  func() bool
	airgapEnabled func() bool
	rawDial       func(ctx context.Context, network, address string) (net.Conn, error)
}

func publicHubDialControl(
	allowedFakeIPs map[netip.Addr]struct{},
	airgapEnabled func() bool,
) func(string, string, syscall.RawConn) error {
	return func(_, address string, _ syscall.RawConn) error {
		if airgapEnabled() {
			return airgap.ErrBlocked
		}
		addrPort, err := netip.ParseAddrPort(address)
		if err != nil {
			return errHubDialPrivateBlocked
		}
		addr := addrPort.Addr()
		if netguard.IsPublicIP(addr) {
			return nil
		}
		if len(allowedFakeIPs) > 0 && netguard.IsTUNFakeIP(addr) {
			if _, ok := allowedFakeIPs[addr.Unmap()]; ok {
				return nil
			}
		}
		return errHubDialPrivateBlocked
	}
}

func publicHubDialContext(timeout time.Duration) func(ctx context.Context, network, address string) (net.Conn, error) {
	return publicHubDialContextWithDeps(timeout, hubDialDeps{})
}

func publicHubDialContextWithDeps(
	timeout time.Duration,
	deps hubDialDeps,
) func(ctx context.Context, network, address string) (net.Conn, error) {
	airgapActive := deps.airgapEnabled
	if airgapActive == nil {
		airgapActive = airgap.Enabled
	}
	baseDialer := &net.Dialer{
		Timeout:   timeout,
		KeepAlive: 30 * time.Second,
		Control:   publicHubDialControl(nil, airgapActive),
	}
	rawDial := baseDialer.DialContext
	if deps.rawDial != nil {
		rawDial = deps.rawDial
	}
	return func(ctx context.Context, network, address string) (net.Conn, error) {
		if airgapActive() {
			host, _, _ := net.SplitHostPort(address)
			airgap.RecordBlocked(&networkactivity.Device, networkactivity.Scope{}, "model", "model_download", host)
			return nil, airgap.ErrBlocked
		}
		host, port, err := net.SplitHostPort(address)
		if err != nil {
			return nil, err
		}
		targets, allowedFakeIPs, err := resolvePublicHubAddrs(ctx, host, deps)
		if err != nil {
			return nil, err
		}
		dialFn := rawDial
		if deps.rawDial == nil && len(allowedFakeIPs) > 0 {
			perDial := &net.Dialer{
				Timeout:   timeout,
				KeepAlive: 30 * time.Second,
				Control:   publicHubDialControl(allowedFakeIPs, airgapActive),
			}
			dialFn = perDial.DialContext
		}
		var lastErr error
		for _, ip := range netguard.PreferIPv4(targets) {
			conn, dialErr := dialFn(ctx, network, net.JoinHostPort(ip.String(), port))
			if dialErr == nil {
				return conn, nil
			}
			lastErr = dialErr
		}
		if lastErr == nil {
			return nil, errHubDialPrivateBlocked
		}
		return nil, lastErr
	}
}

func publicHubAddrs(ctx context.Context, host string) ([]netip.Addr, error) {
	addrs, _, err := resolvePublicHubAddrs(ctx, host, hubDialDeps{})
	return addrs, err
}

func resolvePublicHubAddrs(
	ctx context.Context,
	host string,
	deps hubDialDeps,
) ([]netip.Addr, map[netip.Addr]struct{}, error) {
	airgapActive := deps.airgapEnabled
	if airgapActive == nil {
		airgapActive = airgap.Enabled
	}
	if airgapActive() {
		return nil, nil, airgap.ErrBlocked
	}
	cleanHost := netaddr.NormalizeHost(host)
	if cleanHost == "" || strings.Contains(cleanHost, "%") {
		return nil, nil, errHubDialPrivateBlocked
	}
	if ip, err := netip.ParseAddr(cleanHost); err == nil {
		// Literal IPs (including literal 198.18.x.x) are never allowed through
		// the DNS-resolved TUN Fake-IP path.
		if !netguard.IsPublicIP(ip) {
			return nil, nil, errHubDialPrivateBlocked
		}
		return []netip.Addr{ip.Unmap()}, nil, nil
	}
	if err := netaddr.ValidatePublicHostSyntax(host); err != nil {
		return nil, nil, errHubDialPrivateBlocked
	}
	lookup := deps.lookupNetIP
	if lookup == nil {
		lookup = net.DefaultResolver.LookupNetIP
	}
	hasTUN := deps.hasTUNFakeIP
	if hasTUN == nil {
		hasTUN = netguard.HasActiveTUNFakeIPInterface
	}
	ips, err := lookup(ctx, "ip", host)
	if err != nil {
		return nil, nil, err
	}
	canUseFakeIP := !airgapActive() && netguard.IsPublicHostname(host)
	var checkedTUN, tunActive bool
	tunOK := func() bool {
		if !checkedTUN {
			checkedTUN = true
			tunActive = hasTUN()
		}
		return tunActive
	}
	allowed := make([]netip.Addr, 0, len(ips))
	var allowedFakeIPs map[netip.Addr]struct{}
	for _, ip := range ips {
		if netguard.IsPublicIP(ip) {
			allowed = append(allowed, ip.Unmap())
			continue
		}
		// Narrow TUN Fake-IP allowance: only for validated non-IP public
		// hostnames resolved via DNS when Air-Gap mode is OFF and this machine
		// currently has an UP non-loopback 198.18.0.0/15 interface.
		if canUseFakeIP && netguard.IsTUNFakeIP(ip) && tunOK() {
			unmapped := ip.Unmap()
			if allowedFakeIPs == nil {
				allowedFakeIPs = make(map[netip.Addr]struct{}, len(ips))
			}
			allowedFakeIPs[unmapped] = struct{}{}
			allowed = append(allowed, unmapped)
		}
	}
	if len(allowed) == 0 {
		return nil, nil, errHubDialPrivateBlocked
	}
	return allowed, allowedFakeIPs, nil
}

func sameHubOrigin(a, b *url.URL) bool {
	if a == nil || b == nil {
		return false
	}
	return strings.EqualFold(a.Scheme, b.Scheme) && strings.EqualFold(a.Host, b.Host)
}

func validateHubRedirect(target, original *url.URL) error {
	if target == nil || target.Hostname() == "" || target.User != nil {
		return errors.New("hub redirect target is invalid")
	}
	private, err := netguard.ClassifyHost(target.Hostname())
	if err != nil {
		return err
	}
	originLoopback := original != nil && isLoopbackHostname(original.Hostname())
	targetLoopback := isLoopbackHostname(target.Hostname())
	if private && !(originLoopback && targetLoopback) {
		return errors.New("hub redirect to a private address is not allowed")
	}
	switch strings.ToLower(target.Scheme) {
	case "https":
		return nil
	case "http":
		if originLoopback && targetLoopback {
			return nil
		}
		return errors.New("hub redirect must use https")
	default:
		return errors.New("hub redirect scheme is not allowed")
	}
}

type hubCall struct {
	method string
	rawURL string
	body   []byte
}

func hubDo(ctx context.Context, client *http.Client, method, rawURL, token string, payload []byte) ([]byte, int, error) {
	var reader io.Reader
	if len(payload) > 0 {
		reader = bytes.NewReader(payload)
	}
	request, err := http.NewRequestWithContext(ctx, method, rawURL, reader)
	if err != nil {
		return nil, 0, err
	}
	request.Header.Set("Accept", "application/json")
	request.Header.Set("User-Agent", hubSearchUserAgent)
	if len(payload) > 0 {
		request.Header.Set("Content-Type", "application/json")
	}
	if token != "" {
		request.Header.Set("Authorization", "Bearer "+token)
	}
	response, err := doObserved(client, request, "catalog", "query")
	if err != nil {
		return nil, 0, err
	}
	defer response.Body.Close()
	body, err := io.ReadAll(io.LimitReader(response.Body, maxHubSearchBody+1))
	if err != nil {
		return nil, response.StatusCode, err
	}
	if int64(len(body)) > maxHubSearchBody {
		return nil, response.StatusCode, errHubResponseTooLarge
	}
	return body, response.StatusCode, nil
}

var errHubResponseTooLarge = errors.New("hub response exceeded the size cap")

func buildHubCall(endpoint, hub, query, format, platform, arch string, limit int) (hubCall, error) {
	parsed, err := url.Parse(strings.TrimRight(strings.TrimSpace(endpoint), "/"))
	if err != nil || parsed.Scheme == "" || parsed.Host == "" || parsed.User != nil {
		return hubCall{}, errors.New("hub endpoint is invalid")
	}
	clean := clip(strings.TrimSpace(query), 512)
	preferGGUF := !mlxSupported(platform, arch)
	switch hub {
	case "huggingface":
		parsed.Path = strings.TrimRight(parsed.Path, "/") + "/api/models"
		values := url.Values{}
		values.Set("limit", strconv.Itoa(limit))
		values.Set("sort", "downloads")
		values.Set("direction", "-1")
		if clean != "" {
			values.Set("search", clean)
		}
		switch format {
		case "mlx", "omlx":
			values.Set("filter", "mlx")
		case "gguf":
			values.Set("filter", "gguf")
		case "compatible", "auto":
			if preferGGUF {
				values.Set("filter", "gguf")
			}
		case "all":
			if clean == "" && preferGGUF {
				values.Set("filter", "gguf")
			}
		}
		parsed.RawQuery = values.Encode()
		parsed.Fragment = ""
		return hubCall{method: http.MethodGet, rawURL: parsed.String()}, nil
	case "modelscope":
		parsed.Path = strings.TrimRight(parsed.Path, "/") + "/api/v1/dolphin/models"
		parsed.RawQuery = ""
		parsed.Fragment = ""
		payload, err := json.Marshal(map[string]any{
			"PageSize":        limit,
			"PageNumber":      1,
			"SortBy":          "DownloadsCount",
			"Name":            modelScopeSearchTerm(clean, format, platform, arch),
			"Target":          "",
			"SingleCriterion": []any{},
		})
		if err != nil {
			return hubCall{}, err
		}
		return hubCall{method: http.MethodPut, rawURL: parsed.String(), body: payload}, nil
	default:
		return hubCall{}, errors.New("hub is invalid")
	}
}

func modelScopeSearchTerm(query, format, platform, arch string) string {
	preferGGUF := !mlxSupported(platform, arch)
	isMLXQuery := format == "mlx" || format == "omlx"
	switch {
	case query == "" && isMLXQuery:
		return "MLX"
	case query == "" && (format == "all" || ((format == "auto" || format == "compatible") && !preferGGUF)):
		return ""
	case query == "":
		return "GGUF"
	case (format == "gguf" || ((format == "compatible" || format == "auto") && preferGGUF)) && !strings.Contains(strings.ToLower(query), "gguf"):
		return query + " GGUF"
	case isMLXQuery && !strings.Contains(strings.ToLower(query), "mlx"):
		return query + " MLX"
	default:
		return query
	}
}

func validateHubEndpoint(raw string, allowLoopbackHTTP bool) error {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || strings.ContainsAny(trimmed, "\r\n\x00") {
		return errors.New("hub endpoint is invalid")
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Hostname() == "" || parsed.User != nil || parsed.Opaque != "" {
		return errors.New("hub endpoint is invalid")
	}
	if allowLoopbackHTTP && isLoopbackHostname(parsed.Hostname()) && (parsed.Scheme == "http" || parsed.Scheme == "https") {
		return nil
	}
	if !strings.EqualFold(parsed.Scheme, "https") {
		return errors.New("hub endpoint must use https")
	}
	private, err := netguard.ClassifyHost(parsed.Hostname())
	if err != nil {
		return err
	}
	if private {
		return errors.New("hub endpoint must not target a private address")
	}
	return nil
}

func loopbackTestBase(req CustomHubSearchRequest, endpoint string) bool {
	parsed, err := url.Parse(endpoint)
	if err != nil || !isLoopbackHostname(parsed.Hostname()) {
		return false
	}
	for _, base := range []string{req.HuggingFaceAPIBase, req.ModelScopeAPIBase} {
		if strings.TrimSpace(base) == "" {
			continue
		}
		other, parseErr := url.Parse(base)
		if parseErr == nil && strings.EqualFold(other.Host, parsed.Host) {
			return true
		}
	}
	return false
}

func hubEndpoints(req CustomHubSearchRequest, hub, region string) []string {
	switch hub {
	case "huggingface":
		if base := strings.TrimSpace(req.HuggingFaceAPIBase); base != "" {
			return []string{strings.TrimRight(base, "/")}
		}
		return huggingfaceEndpoints(region, resolveHFEndpoint(req))
	case "modelscope":
		if base := strings.TrimSpace(req.ModelScopeAPIBase); base != "" {
			return []string{strings.TrimRight(base, "/")}
		}
		return []string{modelScopeAPI}
	default:
		return nil
	}
}

func huggingfaceEndpoints(region, hfEndpoint string) []string {
	endpoint := strings.TrimRight(strings.TrimSpace(hfEndpoint), "/")
	switch {
	case endpoint == huggingFaceMirror:
		return []string{huggingFaceMirror, huggingFaceAPI}
	case endpoint != "":
		return []string{endpoint}
	case region == "cn":
		return []string{huggingFaceMirror, huggingFaceAPI}
	default:
		return []string{huggingFaceAPI, huggingFaceMirror}
	}
}

func hubTargets(hub, region string) []string {
	switch hub {
	case "huggingface":
		return []string{"huggingface"}
	case "modelscope":
		return []string{"modelscope"}
	default:
		if region == "cn" {
			return []string{"modelscope", "huggingface"}
		}
		return []string{"huggingface", "modelscope"}
	}
}

func resolveSearchRegion(req CustomHubSearchRequest) string {
	if region := parseExplicitRegion(req.Region); region != "" {
		return region
	}
	regionFile := strings.TrimSpace(req.RegionFile)
	legacyFile := strings.TrimSpace(req.LegacyRegionFile)
	if regionFile == "" && legacyFile == "" {
		if stateDir, ok := lookupEnvCaseInsensitive(req.Env, "LINGER_LOCALMODELS_STATE"); ok {
			if trimmed := strings.TrimSpace(stateDir); filepath.IsAbs(trimmed) {
				regionFile = InstallerRegionFile(trimmed)
				legacyFile = LegacyRuntimeRegionFile(trimmed)
			}
		}
	}
	state := ReadDownloadSourceState(req.Env, regionFile, legacyFile, time.Now().UTC())
	if state.EffectiveRegion != "" {
		return state.EffectiveRegion
	}
	return "global"
}

func resolveHFEndpoint(req CustomHubSearchRequest) string {
	return strings.TrimSpace(req.HFEndpoint)
}

func tokenForHubRequest(hub, rawURL string, req CustomHubSearchRequest, explicitHub bool) string {
	token := ""
	switch hub {
	case "huggingface":
		token = strings.TrimSpace(req.HuggingFaceToken)
	case "modelscope":
		token = strings.TrimSpace(req.ModelScopeToken)
	}
	if token == "" {
		return ""
	}
	parsed, err := url.Parse(rawURL)
	if err != nil || parsed.Hostname() == "" {
		return ""
	}
	scheme := strings.ToLower(parsed.Scheme)
	host := strings.ToLower(strings.TrimSuffix(parsed.Hostname(), "."))
	loopback := isLoopbackHostname(host)
	if scheme != "https" && !(scheme == "http" && loopback && loopbackTestBase(req, rawURL)) {
		return ""
	}
	if prefix := tokenPrefixHub(token); prefix != "" && prefix != hub {
		return ""
	} else if prefix == "" && !explicitHub {
		return ""
	}
	if hub == "huggingface" {
		if isHFMirrorHost(host) {
			return ""
		}
		if loopback || host == "huggingface.co" || host == "www.huggingface.co" {
			return token
		}
		if custom := endpointHost(resolveHFEndpoint(req)); custom != "" && strings.EqualFold(custom, host) {
			return token
		}
		return ""
	}
	if loopback || isModelScopeHost(host) {
		return token
	}
	return ""
}

func tokenPrefixHub(token string) string {
	switch {
	case strings.HasPrefix(token, "hf_"):
		return "huggingface"
	case strings.HasPrefix(token, "ms-"), strings.HasPrefix(token, "ms_"):
		return "modelscope"
	default:
		return ""
	}
}

func isHFMirrorHost(host string) bool {
	host = strings.ToLower(strings.TrimSuffix(host, "."))
	return host == "hf-mirror.com" || strings.HasSuffix(host, ".hf-mirror.com")
}

func isModelScopeHost(host string) bool {
	switch strings.ToLower(strings.TrimSuffix(host, ".")) {
	case "modelscope.cn", "www.modelscope.cn", "modelscope.com", "www.modelscope.com":
		return true
	default:
		return false
	}
}

func isLoopbackHostname(host string) bool {
	host = strings.Trim(strings.ToLower(host), "[]")
	if host == "localhost" {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

func hubBasesAreLoopback(req CustomHubSearchRequest, targets []string) bool {
	if len(targets) == 0 {
		return false
	}
	for _, target := range targets {
		var base string
		switch target {
		case "huggingface":
			base = strings.TrimSpace(req.HuggingFaceAPIBase)
		case "modelscope":
			base = strings.TrimSpace(req.ModelScopeAPIBase)
		}
		if base == "" {
			return false
		}
		parsed, err := url.Parse(base)
		if err != nil || !isLoopbackHostname(parsed.Hostname()) {
			return false
		}
	}
	return true
}

func decodeHubSearch(hub string, body []byte, supported []string, memoryBudget *HubSearchMemoryBudget) ([]CustomHubSearchResult, bool) {
	if len(bytes.TrimSpace(body)) == 0 {
		return nil, false
	}
	var payload any
	if err := json.Unmarshal(body, &payload); err != nil {
		return nil, false
	}
	items := extractHubItems(hub, payload)
	if items == nil {
		return nil, false
	}
	limit := min(len(items), maxHubDecodedItems)
	results := make([]CustomHubSearchResult, 0, limit)
	for i := 0; i < limit; i++ {
		record, ok := items[i].(map[string]any)
		if !ok {
			continue
		}
		decoded, ok := decodeHubItem(hub, record, supported, memoryBudget)
		if ok {
			results = append(results, decoded)
		}
	}
	return results, true
}

func extractHubItems(hub string, payload any) []any {
	if hub == "huggingface" {
		items, ok := payload.([]any)
		if !ok {
			return nil
		}
		return items
	}
	if items, ok := payload.([]any); ok {
		return items
	}
	record, ok := payload.(map[string]any)
	if !ok {
		return nil
	}
	if data, ok := record["Data"].(map[string]any); ok {
		if model, ok := data["Model"].(map[string]any); ok {
			if items, ok := model["Models"].([]any); ok {
				return items
			}
		}
		for _, key := range []string{"Models", "models", "Items", "List"} {
			if items, ok := data[key].([]any); ok {
				return items
			}
		}
	}
	if data, ok := record["Data"].([]any); ok {
		return data
	}
	for _, key := range []string{"Models", "models", "items"} {
		if items, ok := record[key].([]any); ok {
			return items
		}
	}
	return nil
}

func decodeHubItem(hub string, item map[string]any, supported []string, memoryBudget *HubSearchMemoryBudget) (CustomHubSearchResult, bool) {
	owner, title := "", ""
	switch hub {
	case "huggingface":
		repoID := firstString(item, "id", "modelId")
		owner, title = splitRepo(repoID)
	case "modelscope":
		owner = firstString(item, "Path", "Namespace")
		title = firstString(item, "Name", "ModelName")
		if owner == "" && strings.Contains(title, "/") {
			owner, title = splitRepo(title)
		}
	}
	repoID, ok := joinRepo(owner, title)
	if !ok {
		return CustomHubSearchResult{}, false
	}
	tags := hubTags(hub, item)
	libraryName := firstString(item, "library_name", "LibraryName")
	format := classifyHubFormat(repoID, tags, libraryName)
	compatible := formatIn(format, supported)
	quantLabel, estimatedBytes := estimateHubModelMemory(repoID, format, tags, item)
	result := CustomHubSearchResult{
		Hub:                  hub,
		RepoID:               repoID,
		URL:                  repoWebURL(hub, repoID),
		Title:                title,
		Owner:                owner,
		Format:               format,
		Family:               inferHubFamily(repoID, tags),
		Compatible:           compatible,
		Quantization:         quantLabel,
		EstimatedMemoryBytes: estimatedBytes,
		Fit:                  gradeHubModelFit(estimatedBytes, memoryBudget),
		Gated:                hubGated(item),
		Downloads:            firstInt(item, "downloads", "Downloads", "DownloadCount"),
		Likes:                firstInt(item, "likes", "Stars", "Likes"),
		UpdatedAt:            hubUpdatedAt(item),
		Tags:                 tags,
		License:              hubLicense(item, tags),
	}
	populateHubEngineMetadata(&result)
	if !compatible {
		result.IncompatibilityCode = incompatibilityForFormat(format)
	}
	return result, true
}

func populateHubEngineMetadata(result *CustomHubSearchResult) {
	if result == nil || !result.Compatible {
		return
	}
	switch result.Format {
	case "mlx":
		result.CompatibleEngines = []string{EngineOMLX, EngineMLX}
		result.PreferredEngine = EngineOMLX
	case "gguf":
		result.CompatibleEngines = []string{"llama.cpp"}
		result.PreferredEngine = "llama.cpp"
	}
}

func resolveHubMemoryBudget(req CustomHubSearchRequest, platform, arch string) *HubSearchMemoryBudget {
	totalBytes := req.TotalMemoryBytes
	metalBytes := req.MetalWorkingSetBytes
	if totalBytes == 0 && mlxSupported(platform, arch) {
		sameHost := req.Platform == "" ||
			(strings.EqualFold(req.Platform, runtime.GOOS) && (req.Arch == "" || strings.EqualFold(req.Arch, runtime.GOARCH)))
		if sameHost {
			totalBytes, metalBytes = DetectHostUnifiedMemory()
		}
	}
	if totalBytes == 0 {
		return nil
	}
	var safeBudget uint64
	if mlxSupported(platform, arch) {
		safeBudget = computeUnifiedMemorySafeRedlineBytes(totalBytes, metalBytes)
	} else {
		safeBudget = ComputeUnifiedMemoryBudget(totalBytes, metalBytes).SafeCeiling
	}
	if safeBudget == 0 {
		return nil
	}
	var reserveBytes uint64
	if totalBytes > safeBudget {
		reserveBytes = totalBytes - safeBudget
	}
	comfortableBytes := (safeBudget * 80) / 100
	return &HubSearchMemoryBudget{
		TotalBytes:           totalBytes,
		MetalWorkingSetBytes: metalBytes,
		SystemReserveBytes:   reserveBytes,
		SafeBudgetBytes:      safeBudget,
		ComfortableBytes:     comfortableBytes,
		Constrained24GB:      totalBytes <= UnifiedMemory24GiBThresholdBytes,
	}
}

func estimateHubModelMemory(repoID, format string, tags []string, item map[string]any) (string, uint64) {
	quantLabel, bpw := inferHubQuantization(repoID, format, tags)
	paramsB := inferHubParameterCountBillions(repoID, tags, item)
	if paramsB <= 0 || bpw <= 0 {
		return quantLabel, 0
	}
	weightBytes := uint64(paramsB * 1e9 * (bpw / 8.0))
	if weightBytes == 0 {
		return quantLabel, 0
	}
	overhead := max(uint64(1)<<30, (weightBytes*15)/100)
	return quantLabel, weightBytes + overhead
}

func inferHubQuantization(repoID, format string, tags []string) (string, float64) {
	haystack := strings.ToLower(repoID + " " + strings.Join(tags, " "))
	rules := []struct {
		needle string
		label  string
		bpw    float64
	}{
		{"mxfp4-q8", "MXFP4-Q8", 5.0},
		{"mxfp4_q8", "MXFP4-Q8", 5.0},
		{"mxfp4", "MXFP4", 4.6},
		{"oq4e", "oQ4e", 4.6},
		{"oq4", "oQ4", 4.6},
		{"q4_k_m", "Q4_K_M", 4.8},
		{"q4_k_s", "Q4_K_S", 4.6},
		{"q4_k_l", "Q4_K_L", 5.0},
		{"iq4_xs", "IQ4_XS", 4.3},
		{"iq4_nl", "IQ4_NL", 4.5},
		{"4bit", "4bit", 4.6},
		{"4-bit", "4bit", 4.6},
		{"int4", "int4", 4.6},
		{"fp4", "fp4", 4.6},
		{"q4_0", "Q4_0", 4.6},
		{"awq", "AWQ", 4.6},
		{"gptq", "GPTQ", 4.6},
		{"2bit", "2bit", 2.5},
		{"2-bit", "2bit", 2.5},
		{"iq2", "IQ2", 2.5},
		{"q2_k", "Q2_K", 2.8},
		{"3bit", "3bit", 3.5},
		{"3-bit", "3bit", 3.5},
		{"oq3", "oQ3", 3.5},
		{"iq3", "IQ3", 3.5},
		{"q3_k", "Q3_K", 3.6},
		{"5bit", "5bit", 5.5},
		{"5-bit", "5bit", 5.5},
		{"q5_k", "Q5_K", 5.6},
		{"6bit", "6bit", 6.6},
		{"6-bit", "6bit", 6.6},
		{"oq6", "oQ6", 6.6},
		{"q6_k", "Q6_K", 6.6},
		{"8bit", "8bit", 8.5},
		{"8-bit", "8bit", 8.5},
		{"oq8", "oQ8", 8.5},
		{"q8_0", "Q8_0", 8.5},
		{"fp8", "FP8", 8.5},
		{"int8", "int8", 8.5},
		{"bf16", "BF16", 16.0},
		{"fp16", "FP16", 16.0},
		{"f16", "F16", 16.0},
		{"16bit", "16bit", 16.0},
		{"16-bit", "16bit", 16.0},
		{"fp32", "FP32", 32.0},
		{"f32", "F32", 32.0},
	}
	for _, rule := range rules {
		if strings.Contains(haystack, rule.needle) {
			return rule.label, rule.bpw
		}
	}
	switch format {
	case "mlx", "gguf":
		return "", 4.6
	case "safetensors":
		return "BF16", 16.0
	default:
		return "", 0
	}
}

func inferHubParameterCountBillions(repoID string, tags []string, item map[string]any) float64 {
	if st, ok := item["safetensors"].(map[string]any); ok {
		if total := firstInt(st, "total"); total >= 100_000_000 {
			paramsB := float64(total) / 1e9
			if paramsB >= 0.1 && paramsB <= 2000 {
				return paramsB
			}
		}
	}
	candidates := append([]string{repoID}, tags...)
	for _, text := range candidates {
		if m := hubMoEParamPattern.FindStringSubmatch(text); len(m) == 3 {
			experts, err1 := strconv.ParseFloat(m[1], 64)
			sizeB, err2 := strconv.ParseFloat(m[2], 64)
			if err1 == nil && err2 == nil {
				// Account for shared attention layers in sparse MoE checkpoints (~0.84x).
				total := experts * sizeB * 0.84
				if total >= 0.1 && total <= 2000 {
					return total
				}
			}
		}
		if m := hubParamCountPattern.FindStringSubmatch(text); len(m) == 2 {
			parsed, err := strconv.ParseFloat(m[1], 64)
			if err == nil && parsed >= 0.1 && parsed <= 2000 {
				return parsed
			}
		}
	}
	return 0
}

func gradeHubModelFit(estimatedBytes uint64, budget *HubSearchMemoryBudget) string {
	if budget == nil || budget.SafeBudgetBytes == 0 {
		return ""
	}
	if estimatedBytes == 0 {
		return HubFitUnknown
	}
	if estimatedBytes <= budget.ComfortableBytes {
		return HubFitFitsComfortably
	}
	if estimatedBytes <= budget.SafeBudgetBytes {
		return HubFitTightFit
	}
	return HubFitExceedsBudget
}

func filterHubResults(results []CustomHubSearchResult, format string, supported []string) []CustomHubSearchResult {
	filtered := make([]CustomHubSearchResult, 0, len(results))
	for _, result := range results {
		switch format {
		case "all":
			filtered = append(filtered, result)
		case "gguf", "mlx":
			if result.Format == format {
				filtered = append(filtered, result)
			}
		case "omlx":
			if result.Format == "mlx" {
				filtered = append(filtered, result)
			}
		default:
			if result.Compatible || (format == "auto" && formatIn(result.Format, supported)) {
				filtered = append(filtered, result)
			}
		}
	}
	return filtered
}

func rankHubResults(results []CustomHubSearchResult, limit int, platform, arch, format string, omlxAvailable bool) []CustomHubSearchResult {
	best := make(map[string]CustomHubSearchResult, len(results))
	order := make([]string, 0, len(results))
	for _, result := range results {
		key := result.Hub + "\n" + strings.ToLower(result.RepoID)
		current, ok := best[key]
		if !ok {
			best[key] = result
			order = append(order, key)
			continue
		}
		if result.Downloads > current.Downloads || (result.Downloads == current.Downloads && result.Likes > current.Likes) {
			best[key] = result
		}
	}
	ranked := make([]CustomHubSearchResult, 0, len(order))
	for _, key := range order {
		ranked = append(ranked, best[key])
	}
	appleSiliconPrioritized := mlxSupported(platform, arch) && format != "all" && format != "gguf"
	preferMLXFormat := format == "auto" || format == "compatible" || omlxAvailable
	sort.SliceStable(ranked, func(i, j int) bool {
		if appleSiliconPrioritized {
			aFits := ranked[i].Fit != HubFitExceedsBudget
			bFits := ranked[j].Fit != HubFitExceedsBudget
			if aFits != bFits {
				return aFits
			}
			if preferMLXFormat {
				aMLX := ranked[i].Format == "mlx"
				bMLX := ranked[j].Format == "mlx"
				if aMLX != bMLX {
					return aMLX
				}
			}
			aFitRank := hubFitSortRank(ranked[i].Fit)
			bFitRank := hubFitSortRank(ranked[j].Fit)
			if aFitRank != bFitRank {
				return aFitRank > bFitRank
			}
			if ranked[i].Format == "mlx" && ranked[j].Format == "mlx" {
				aPref := isPreferredOMLXHubCandidate(ranked[i])
				bPref := isPreferredOMLXHubCandidate(ranked[j])
				if aPref != bPref {
					return aPref
				}
			}
		}
		if ranked[i].Downloads != ranked[j].Downloads {
			return ranked[i].Downloads > ranked[j].Downloads
		}
		if ranked[i].Likes != ranked[j].Likes {
			return ranked[i].Likes > ranked[j].Likes
		}
		left := strings.ToLower(ranked[i].RepoID)
		right := strings.ToLower(ranked[j].RepoID)
		if left != right {
			return left < right
		}
		return ranked[i].Hub < ranked[j].Hub
	})
	if len(ranked) > limit {
		ranked = ranked[:limit]
	}
	return ranked
}

func hubFitSortRank(fit string) int {
	switch fit {
	case HubFitFitsComfortably:
		return 3
	case HubFitTightFit:
		return 2
	case HubFitUnknown, "":
		return 1
	default:
		return 0
	}
}

func isPreferredOMLXHubCandidate(result CustomHubSearchResult) bool {
	if result.Format != "mlx" {
		return false
	}
	lowerOwner := strings.ToLower(result.Owner)
	lowerRepo := strings.ToLower(result.RepoID)
	if lowerOwner == "mlx-community" || lowerOwner == "omlx-community" {
		return true
	}
	for _, tag := range result.Tags {
		if strings.EqualFold(tag, "omlx") {
			return true
		}
	}
	if strings.Contains(lowerRepo, "omlx") ||
		strings.Contains(lowerRepo, "-mlx-4bit") ||
		strings.Contains(lowerRepo, "-4bit") ||
		strings.Contains(lowerRepo, "oq4") ||
		strings.Contains(lowerRepo, "mxfp4") {
		return true
	}
	return false
}

func classifyHubFormat(repoID string, tags []string, libraryName string) string {
	lowerRepo := strings.ToLower(repoID)
	lowerLib := strings.ToLower(libraryName)
	owner := lowerRepo
	if slash := strings.IndexByte(lowerRepo, '/'); slash >= 0 {
		owner = lowerRepo[:slash]
	}
	for _, tag := range tags {
		if strings.EqualFold(tag, "gguf") {
			return "gguf"
		}
	}
	if strings.Contains(lowerRepo, "gguf") || lowerLib == "gguf" {
		return "gguf"
	}
	for _, tag := range tags {
		switch strings.ToLower(tag) {
		case "mlx", "omlx", "mlx-lm", "mlx-vlm", "mlx-swift", "apple-mlx":
			return "mlx"
		}
	}
	switch lowerLib {
	case "mlx", "omlx", "mlx-lm", "mlx-vlm":
		return "mlx"
	}
	if owner == "mlx-community" || owner == "omlx-community" ||
		strings.Contains(lowerRepo, "-mlx") || strings.Contains(lowerRepo, "_mlx") ||
		strings.Contains(lowerRepo, "/mlx-") || strings.Contains(lowerRepo, "/mlx_") ||
		strings.Contains(lowerRepo, ".mlx") || strings.Contains(lowerRepo, "omlx") ||
		strings.Contains(lowerRepo, "-oq4") || strings.Contains(lowerRepo, "_oq4") {
		return "mlx"
	}
	for _, tag := range tags {
		if strings.EqualFold(tag, "safetensors") || strings.EqualFold(tag, "transformers") {
			return "safetensors"
		}
	}
	if lowerLib == "transformers" {
		return "safetensors"
	}
	return "unknown"
}

func inferHubFamily(repoID string, tags []string) string {
	haystack := strings.ToLower(repoID + " " + strings.Join(tags, " "))
	rules := []struct {
		family  string
		needles []string
	}{
		{"qwen", []string{"qwen"}},
		{"gemma", []string{"gemma"}},
		{"llama", []string{"llama", "codellama"}},
		{"openai", []string{"gpt-oss", "gpt_oss"}},
		{"deepseek", []string{"deepseek"}},
		{"mistral", []string{"mistral", "mixtral", "devstral"}},
		{"phi", []string{"phi"}},
		{"glm", []string{"glm", "chatglm"}},
		{"kimi", []string{"kimi"}},
	}
	for _, rule := range rules {
		for _, needle := range rule.needles {
			if strings.Contains(haystack, needle) {
				return rule.family
			}
		}
	}
	return "unknown"
}

func incompatibilityForFormat(format string) string {
	switch format {
	case "mlx":
		return "mlx_unsupported"
	case "safetensors":
		return "raw_safetensors"
	default:
		return "no_runnable_files"
	}
}

func hubTags(hub string, item map[string]any) []string {
	var raw []any
	switch hub {
	case "huggingface":
		raw, _ = item["tags"].([]any)
	default:
		for _, key := range []string{"Tags", "Frameworks", "Libraries", "Tasks", "tags"} {
			if values, ok := item[key].([]any); ok {
				raw = append(raw, values...)
			}
		}
	}
	tags := make([]string, 0, len(raw))
	seen := map[string]struct{}{}
	for _, value := range raw {
		text := ""
		switch typed := value.(type) {
		case string:
			text = strings.TrimSpace(typed)
		case map[string]any:
			text = firstString(typed, "Name", "ChineseName")
		}
		if text == "" || strings.ContainsAny(text, "\r\n\x00") || len(text) > 64 {
			continue
		}
		key := strings.ToLower(text)
		if _, ok := seen[key]; ok {
			continue
		}
		seen[key] = struct{}{}
		tags = append(tags, text)
		if len(tags) == maxHubSearchTags {
			break
		}
	}
	return tags
}

func hubLicense(item map[string]any, tags []string) string {
	if card, ok := item["cardData"].(map[string]any); ok {
		switch license := card["license"].(type) {
		case string:
			if text := strings.TrimSpace(license); text != "" {
				return clip(text, 128)
			}
		case []any:
			if len(license) > 0 {
				if text, ok := license[0].(string); ok && strings.TrimSpace(text) != "" {
					return clip(strings.TrimSpace(text), 128)
				}
			}
		}
	}
	if text := firstString(item, "License", "license"); text != "" {
		return clip(text, 128)
	}
	for _, tag := range tags {
		if strings.HasPrefix(strings.ToLower(tag), "license:") {
			return clip(strings.TrimSpace(tag[len("license:"):]), 128)
		}
	}
	return ""
}

func hubGated(item map[string]any) bool {
	for _, key := range []string{"gated", "IsGated", "Gated"} {
		switch value := item[key].(type) {
		case bool:
			if value {
				return true
			}
		case string:
			trimmed := strings.TrimSpace(value)
			if trimmed != "" && !strings.EqualFold(trimmed, "false") {
				return true
			}
		case float64:
			if value != 0 {
				return true
			}
		}
	}
	return false
}

func hubUpdatedAt(item map[string]any) string {
	for _, key := range []string{"LastUpdatedTime", "GmtModified"} {
		if stamp := unixToRFC3339(item[key]); stamp != "" {
			return stamp
		}
	}
	return firstString(item, "lastModified", "createdAt")
}

func unixToRFC3339(value any) string {
	switch typed := value.(type) {
	case float64:
		if typed > 1_000_000_000 && typed < float64(math.MaxInt64) {
			return time.Unix(int64(typed), 0).UTC().Format(time.RFC3339)
		}
	case json.Number:
		parsed, err := typed.Int64()
		if err == nil && parsed > 1_000_000_000 {
			return time.Unix(parsed, 0).UTC().Format(time.RFC3339)
		}
	}
	return ""
}

func repoWebURL(hub, repoID string) string {
	if hub == "modelscope" {
		return "https://modelscope.cn/models/" + repoID
	}
	return "https://huggingface.co/" + repoID
}

func splitRepo(repoID string) (string, string) {
	repoID = strings.TrimSpace(repoID)
	owner, name, ok := strings.Cut(repoID, "/")
	if !ok {
		return "", ""
	}
	return strings.TrimSpace(owner), strings.TrimSpace(name)
}

func joinRepo(owner, name string) (string, bool) {
	owner = strings.TrimSpace(owner)
	name = strings.TrimSpace(name)
	if owner == "" || name == "" || strings.Contains(owner, "/") || strings.Contains(name, "/") {
		return "", false
	}
	if owner == "." || owner == ".." || name == "." || name == ".." {
		return "", false
	}
	if strings.ContainsAny(owner+name, " \t\r\n\\?#\x00") {
		return "", false
	}
	return owner + "/" + name, true
}

func firstString(item map[string]any, keys ...string) string {
	for _, key := range keys {
		value, ok := item[key]
		if !ok || value == nil {
			continue
		}
		switch typed := value.(type) {
		case string:
			if text := strings.TrimSpace(typed); text != "" {
				return text
			}
		case float64:
			if typed > 0 {
				return strconv.FormatInt(int64(typed), 10)
			}
		case json.Number:
			return typed.String()
		}
	}
	return ""
}

func firstInt(item map[string]any, keys ...string) int64 {
	for _, key := range keys {
		value, ok := item[key]
		if !ok || value == nil {
			continue
		}
		switch typed := value.(type) {
		case float64:
			if typed > 0 && typed <= float64(math.MaxInt64) {
				return int64(typed)
			}
		case json.Number:
			if parsed, err := typed.Int64(); err == nil && parsed > 0 {
				return parsed
			}
		case string:
			if parsed, err := strconv.ParseInt(strings.TrimSpace(typed), 10, 64); err == nil && parsed > 0 {
				return parsed
			}
		}
	}
	return 0
}

func mlxSupported(platform, arch string) bool {
	return platform == "darwin" && arch == "arm64"
}

func supportedHubFormats(platform, arch string) []string {
	if mlxSupported(platform, arch) {
		return []string{"gguf", "mlx"}
	}
	return []string{"gguf"}
}

func searchPlatform(req CustomHubSearchRequest) (string, string) {
	platform := strings.TrimSpace(req.Platform)
	if platform == "" {
		platform = runtime.GOOS
	}
	arch := strings.TrimSpace(req.Arch)
	if arch == "" {
		arch = runtime.GOARCH
	}
	return platform, arch
}

func formatIn(format string, supported []string) bool {
	for _, item := range supported {
		if item == format {
			return true
		}
	}
	return false
}

func validHubChoice(hub string) bool {
	switch hub {
	case "all", "huggingface", "modelscope":
		return true
	default:
		return false
	}
}

func validFormatChoice(format string) bool {
	switch format {
	case "auto", "compatible", "gguf", "mlx", "omlx", "all":
		return true
	default:
		return false
	}
}

func clampHubSearchLimit(limit int) int {
	switch {
	case limit == 0:
		return defaultHubSearchLimit
	case limit < 1:
		return 1
	case limit > maxHubSearchLimit:
		return maxHubSearchLimit
	default:
		return limit
	}
}

func endpointHost(raw string) string {
	parsed, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || parsed.Hostname() == "" {
		return strings.TrimSpace(raw)
	}
	return parsed.Hostname()
}

func scrubHubText(text string, tokens ...string) string {
	scrubbed := text
	for _, token := range tokens {
		token = strings.TrimSpace(token)
		if len(token) < 4 {
			continue
		}
		scrubbed = strings.ReplaceAll(scrubbed, "Bearer "+token, "Bearer [REDACTED]")
		scrubbed = strings.ReplaceAll(scrubbed, token, "[REDACTED]")
	}
	return redact.Text(scrubbed)
}

func isTimeoutError(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled) {
		return true
	}
	var netErr net.Error
	return errors.As(err, &netErr) && netErr.Timeout()
}

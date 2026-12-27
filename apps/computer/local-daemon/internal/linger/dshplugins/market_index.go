package dshplugins

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/netaddr"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

const (
	maxMarketIndexBytes  = 2 * 1024 * 1024
	maxInlineIconBytes   = 32 * 1024
	maxPackageNameLength = 214
	maxPublishTimestamp  = int64(100_000_000_000)
	marketFetchTimeout   = 15 * time.Second
	marketNetworkSource  = "dsh_plugins"
	marketNetworkKind    = "market_index"
)

var (
	npmPackageNameRe = regexp.MustCompile(`^(?:@[a-z0-9][a-z0-9._~-]*/)?[a-z0-9][a-z0-9._~-]*$`)
	languageIDRe     = regexp.MustCompile(`^[a-z]{2,8}(?:-[a-z0-9]{1,8})*$`)
	semverExactRe    = regexp.MustCompile(`^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$`)
	commitHex40Re    = regexp.MustCompile(`^[0-9a-f]{40}$`)
	pathSegmentRe    = regexp.MustCompile(`^[A-Za-z0-9._@+-]+$`)
	dataIconRe       = regexp.MustCompile(`^data:(?:image/svg\+xml|image/png|image/jpeg|image/webp);base64,([A-Za-z0-9+/]*={0,2})$`)
	gitRepoPathRe    = regexp.MustCompile(`^(?:/[^/]+){2,}$`)
	tarballSuffixRe  = regexp.MustCompile(`(?i)\.(?:tgz|tar\.gz)$`)
)

func isValidNPMPackageName(name string) bool {
	return len(name) > 0 && len(name) <= maxPackageNameLength && npmPackageNameRe.MatchString(name)
}

func isValidExactSemver(version string) bool {
	return semverExactRe.MatchString(strings.TrimSpace(version))
}

func isValidCommitSHA(commit string) bool {
	return commitHex40Re.MatchString(strings.TrimSpace(commit))
}

// MarketFetchOptions configures market index network retrieval.
type MarketFetchOptions struct {
	HTTPClient        *http.Client
	Recorder          *networkactivity.Ledger
	RuntimeVersion    string
	HostPlatform      string
	AllowLoopbackHTTP bool
	Now               func() time.Time
}

// FetchAndValidateMarketIndex downloads a format-1 plugin market index JSON
// document while enforcing Air-Gapped Mode (`AIRGAP_BLOCKED` + 0-byte
// `blocked_by_airgap` audit), recording network activity, and strictly
// validating format 1 fields (`dsh.manifestVersion`, `dsh.bundle.platforms`,
// `engines.dsh`, pinned versions / commit hashes).
func FetchAndValidateMarketIndex(
	ctx context.Context,
	rawIndexURL string,
	opts MarketFetchOptions,
) (*MarketIndexSummary, error) {
	parsedURL, err := validateMarketIndexURL(rawIndexURL, opts.AllowLoopbackHTTP)
	if err != nil {
		return nil, err
	}
	recorder := opts.Recorder
	if recorder == nil {
		recorder = &networkactivity.Device
	}
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}

	// Hard Air-Gapped Mode pre-dial check: refuse before opening any socket
	// and record a 0-byte blocked_by_airgap event.
	if airgap.Enabled() {
		if err := netaddr.ValidateLoopbackHostSyntax(parsedURL.Hostname()); err != nil || !opts.AllowLoopbackHTTP {
			airgap.RecordBlocked(recorder, networkactivity.Scope{}, marketNetworkSource, marketNetworkKind, parsedURL.Hostname())
			return nil, newCodedError(
				ErrCodeAirgapBlocked,
				"Air-Gapped Mode is active: refreshing online extension catalogs is blocked.",
				airgap.ErrBlocked,
			)
		}
	}

	fetchCtx, cancel := context.WithTimeout(ctx, marketFetchTimeout)
	defer cancel()

	client := opts.HTTPClient
	if client == nil {
		transport := newMarketIndexTransport(opts.AllowLoopbackHTTP, recorder)
		defer transport.CloseIdleConnections()
		client = &http.Client{
			Transport: transport,
			Timeout:   marketFetchTimeout,
			CheckRedirect: func(req *http.Request, via []*http.Request) error {
				if len(via) >= 3 {
					return fmt.Errorf("too many redirects")
				}
				nextURL, vErr := validateMarketIndexURL(req.URL.String(), opts.AllowLoopbackHTTP)
				if vErr != nil {
					return vErr
				}
				previousHTTPS := len(via) > 0 && strings.EqualFold(via[len(via)-1].URL.Scheme, "https")
				if (strings.EqualFold(parsedURL.Scheme, "https") || previousHTTPS) && !strings.EqualFold(nextURL.Scheme, "https") {
					return fmt.Errorf("catalog redirect downgrade from https to http is not allowed")
				}
				if airgap.Enabled() && (!opts.AllowLoopbackHTTP || netaddr.ValidateLoopbackHostSyntax(nextURL.Hostname()) != nil) {
					airgap.RecordBlocked(recorder, networkactivity.Scope{}, marketNetworkSource, marketNetworkKind, nextURL.Hostname())
					return airgap.ErrBlocked
				}
				return nil
			},
		}
	}

	req, err := http.NewRequestWithContext(fetchCtx, http.MethodGet, parsedURL.String(), nil)
	if err != nil {
		return nil, newCodedError(ErrCodeInvalidMarketIndex, "Unable to create extension catalog request.", err)
	}
	req.Header.Set("Accept", "application/json")

	resp, err := client.Do(req)
	if err != nil {
		if airgap.Enabled() {
			return nil, newCodedError(
				ErrCodeAirgapBlocked,
				"Air-Gapped Mode is active: refreshing online extension catalogs is blocked.",
				err,
			)
		}
		recorder.RecordTransfer(networkactivity.Scope{}, marketNetworkSource, marketNetworkKind, parsedURL.Hostname(), 0, 0, false, "failed")
		return nil, newCodedError(ErrCodeInvalidMarketIndex, "Could not reach the extension catalog address.", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		recorder.RecordTransfer(networkactivity.Scope{}, marketNetworkSource, marketNetworkKind, parsedURL.Hostname(), 0, 0, false, "failed")
		return nil, newCodedError(
			ErrCodeInvalidMarketIndex,
			fmt.Sprintf("The extension catalog returned HTTP status %d.", resp.StatusCode),
			nil,
		)
	}

	body, err := io.ReadAll(io.LimitReader(resp.Body, maxMarketIndexBytes+1))
	if err != nil {
		recorder.RecordTransfer(networkactivity.Scope{}, marketNetworkSource, marketNetworkKind, parsedURL.Hostname(), 0, int64(len(body)), false, "failed")
		return nil, newCodedError(ErrCodeInvalidMarketIndex, "Failed to read extension catalog response.", err)
	}
	if len(body) > maxMarketIndexBytes {
		recorder.RecordTransfer(networkactivity.Scope{}, marketNetworkSource, marketNetworkKind, parsedURL.Hostname(), 0, int64(len(body)), false, "failed")
		return nil, newCodedError(ErrCodeInvalidMarketIndex, "The extension catalog exceeds the maximum allowed size.", nil)
	}

	recorder.RecordTransfer(networkactivity.Scope{}, marketNetworkSource, marketNetworkKind, parsedURL.Hostname(), 0, int64(len(body)), false, "complete")

	summary, err := ParseAndValidateMarketIndex(body, parsedURL.String(), opts.RuntimeVersion, opts.HostPlatform, nowFn())
	if err != nil {
		return nil, err
	}
	return summary, nil
}

func newMarketIndexTransport(allowLoopbackHTTP bool, recorder *networkactivity.Ledger) *http.Transport {
	publicDial := netaddr.DialContext(netaddr.PolicyPublicOnly, marketFetchTimeout)
	dialFn := publicDial
	if allowLoopbackHTTP {
		loopbackDial := netaddr.DialContext(netaddr.PolicyLoopbackOnly, marketFetchTimeout)
		dialFn = func(ctx context.Context, network, addr string) (net.Conn, error) {
			host, _, err := net.SplitHostPort(addr)
			if err == nil && netaddr.ValidateLoopbackHostSyntax(host) == nil {
				return loopbackDial(ctx, network, addr)
			}
			return publicDial(ctx, network, addr)
		}
	}
	transport := &http.Transport{
		// Never inherit ambient HTTP(S)_PROXY: proxy tunneling bypasses
		// connect-time public-IP SSRF enforcement.
		Proxy:               nil,
		DialContext:         dialFn,
		TLSHandshakeTimeout: 10 * time.Second,
		IdleConnTimeout:     30 * time.Second,
	}
	return airgap.GuardTransportInPlace(transport, recorder, marketNetworkSource, marketNetworkKind)
}

func hasBackslashInURLAuthority(raw string) bool {
	if _, afterScheme, ok := strings.Cut(raw, "://"); ok {
		authority := afterScheme
		if idx := strings.IndexAny(authority, "/?#"); idx >= 0 {
			authority = authority[:idx]
		}
		return strings.ContainsRune(authority, '\\')
	}
	return false
}

func validateMarketIndexURL(raw string, allowLoopbackHTTP bool) (*url.URL, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, newCodedError(ErrCodeInvalidMarketIndex, "An extension catalog address is required.", nil)
	}
	if strings.ContainsAny(trimmed, " \t\r\n") || hasBackslashInURLAuthority(trimmed) {
		return nil, newCodedError(ErrCodeInvalidMarketIndex, "Enter a valid extension catalog address.", nil)
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || !parsed.IsAbs() || parsed.Opaque != "" || parsed.Hostname() == "" {
		return nil, newCodedError(ErrCodeInvalidMarketIndex, "Enter a valid extension catalog address.", err)
	}
	if parsed.User != nil || parsed.Fragment != "" {
		return nil, newCodedError(ErrCodeInvalidMarketIndex, "Catalog addresses cannot include credentials or URL fragments.", nil)
	}
	scheme := strings.ToLower(parsed.Scheme)
	host := parsed.Hostname()
	switch scheme {
	case "https":
		if err := netaddr.ValidatePublicHostSyntax(host); err != nil {
			if !allowLoopbackHTTP || netaddr.ValidateLoopbackHostSyntax(host) != nil {
				return nil, newCodedError(ErrCodeInvalidMarketIndex, "Catalog address must target a public HTTPS host.", err)
			}
		}
	case "http":
		if !allowLoopbackHTTP || netaddr.ValidateLoopbackHostSyntax(host) != nil {
			return nil, newCodedError(ErrCodeInvalidMarketIndex, "Catalog addresses must use HTTPS.", nil)
		}
	default:
		return nil, newCodedError(ErrCodeInvalidMarketIndex, "Catalog addresses must use HTTPS.", nil)
	}
	parsed.Scheme = scheme
	return parsed, nil
}

// ParseAndValidateMarketIndex validates a format-1 plugin market index JSON
// payload strictly against DeepSeek Harness's specification.
func ParseAndValidateMarketIndex(
	raw []byte,
	indexURL string,
	runtimeVersion string,
	hostPlatform string,
	refreshedAt time.Time,
) (*MarketIndexSummary, error) {
	baseURL, err := url.Parse(strings.TrimSpace(indexURL))
	if err != nil || !baseURL.IsAbs() {
		return nil, newCodedError(ErrCodeInvalidMarketIndex, "Catalog address must be absolute.", err)
	}
	if hostPlatform == "" {
		hostPlatform = currentNodePlatform()
	}

	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		return nil, newCodedError(ErrCodeInvalidMarketIndex, "Catalog response is not valid JSON.", err)
	}
	formatNum, ok := doc["format"].(float64)
	if !ok || formatNum != 1 {
		return nil, newCodedError(ErrCodeInvalidMarketIndex, "Unsupported extension catalog format version.", nil)
	}

	titleEn, titleZh, err := parseLocalizedTextField(doc["title"], "$.title", true)
	if err != nil {
		return nil, err
	}
	descEn, descZh, err := parseLocalizedTextField(doc["description"], "$.description", false)
	if err != nil {
		return nil, err
	}

	pluginsRaw, ok := doc["plugins"].([]any)
	if !ok {
		return nil, newCodedError(ErrCodeInvalidMarketIndex, "Catalog plugins field must be a list.", nil)
	}

	seenNames := map[string]bool{}
	entries := make([]ExtensionEntry, 0, len(pluginsRaw))
	for idx, item := range pluginsRaw {
		obj, ok := item.(map[string]any)
		if !ok {
			return nil, newCodedError(ErrCodeInvalidMarketIndex, fmt.Sprintf("Catalog entry %d is malformed.", idx+1), nil)
		}
		entry, err := parseMarketPluginEntry(obj, idx, baseURL, runtimeVersion, hostPlatform)
		if err != nil {
			return nil, err
		}
		if seenNames[entry.PackageName] {
			return nil, newCodedError(ErrCodeInvalidMarketIndex, fmt.Sprintf("Catalog contains duplicate entry %q.", entry.PackageName), nil)
		}
		seenNames[entry.PackageName] = true
		entries = append(entries, entry)
	}

	return &MarketIndexSummary{
		IndexURL:      baseURL.String(),
		Title:         titleEn,
		TitleZh:       titleZh,
		Description:   descEn,
		DescriptionZh: descZh,
		RefreshedAt:   refreshedAt.UTC().Format(time.RFC3339),
		PluginCount:   len(entries),
		Plugins:       entries,
	}, nil
}

func parseLocalizedTextField(val any, fieldPath string, required bool) (en, zh string, err error) {
	if val == nil {
		if required {
			return "", "", newCodedError(ErrCodeInvalidMarketIndex, fmt.Sprintf("Catalog field %s is required.", fieldPath), nil)
		}
		return "", "", nil
	}
	switch v := val.(type) {
	case string:
		trimmed := strings.TrimSpace(v)
		if trimmed == "" {
			return "", "", newCodedError(ErrCodeInvalidMarketIndex, fmt.Sprintf("Catalog field %s cannot be blank.", fieldPath), nil)
		}
		return trimmed, "", nil
	case map[string]any:
		for lang, rawText := range v {
			if !languageIDRe.MatchString(lang) {
				return "", "", newCodedError(ErrCodeInvalidMarketIndex, fmt.Sprintf("Catalog field %s has invalid language key %q.", fieldPath, lang), nil)
			}
			text, ok := rawText.(string)
			if !ok || strings.TrimSpace(text) == "" {
				return "", "", newCodedError(ErrCodeInvalidMarketIndex, fmt.Sprintf("Catalog field %s.%s must be a non-empty string.", fieldPath, lang), nil)
			}
			if lang == "en" {
				en = strings.TrimSpace(text)
			} else if lang == "zh" || strings.HasPrefix(lang, "zh-") {
				if zh == "" {
					zh = strings.TrimSpace(text)
				}
			}
		}
		if en == "" {
			return "", "", newCodedError(ErrCodeInvalidMarketIndex, fmt.Sprintf("Catalog field %s must include an English value.", fieldPath), nil)
		}
		return en, zh, nil
	default:
		return "", "", newCodedError(ErrCodeInvalidMarketIndex, fmt.Sprintf("Catalog field %s has invalid type.", fieldPath), nil)
	}
}

type validatedMarketVersion struct {
	version        string
	sourceType     string
	registry       string
	gitURL         string
	gitCommit      string
	gitPath        string
	enginesDSH     string
	compatible     bool
	platforms      []string
	manifestVer    int
	platformChecks bool
}

func parseMarketPluginEntry(
	obj map[string]any,
	idx int,
	baseURL *url.URL,
	runtimeVersion string,
	hostPlatform string,
) (ExtensionEntry, error) {
	nameRaw, _ := obj["name"].(string)
	pkgName := strings.TrimSpace(nameRaw)
	if !isValidNPMPackageName(pkgName) {
		return ExtensionEntry{}, newCodedError(ErrCodeInvalidMarketIndex, fmt.Sprintf("Catalog entry %d has an invalid package identifier.", idx+1), nil)
	}

	titleEn, titleZh, err := parseLocalizedTextField(obj["title"], fmt.Sprintf("$.plugins[%d].title", idx), false)
	if err != nil {
		return ExtensionEntry{}, err
	}
	if titleEn == "" {
		titleEn = humanizeBundleName(pkgName)
	}
	descEn, descZh, err := parseLocalizedTextField(obj["description"], fmt.Sprintf("$.plugins[%d].description", idx), false)
	if err != nil {
		return ExtensionEntry{}, err
	}

	iconStr := ""
	if rawIcon, exists := obj["icon"]; exists && rawIcon != nil {
		s, ok := rawIcon.(string)
		if !ok || strings.TrimSpace(s) == "" {
			return ExtensionEntry{}, newCodedError(ErrCodeInvalidMarketIndex, fmt.Sprintf("Catalog entry %q has an invalid icon.", pkgName), nil)
		}
		iconStr, err = validateMarketIcon(strings.TrimSpace(s), baseURL)
		if err != nil {
			return ExtensionEntry{}, err
		}
	}

	// Optional dsh manifest metadata at plugin or version level (`dsh.manifestVersion`, `dsh.bundle.platforms`).
	manifestVersion := 1
	var platforms []string
	if dshMeta, ok := obj["dsh"].(map[string]any); ok {
		mv, plats, mErr := parseMarketDSHMetadata(dshMeta, pkgName)
		if mErr != nil {
			return ExtensionEntry{}, mErr
		}
		manifestVersion = mv
		platforms = plats
	}

	versionsRaw, ok := obj["versions"].([]any)
	if !ok || len(versionsRaw) == 0 {
		return ExtensionEntry{}, newCodedError(ErrCodeInvalidMarketIndex, fmt.Sprintf("Catalog entry %q must include at least one version.", pkgName), nil)
	}

	seenVersions := map[string]bool{}
	parsedVersions := make([]validatedMarketVersion, 0, len(versionsRaw))
	for vIdx, rawVer := range versionsRaw {
		vObj, ok := rawVer.(map[string]any)
		if !ok {
			return ExtensionEntry{}, newCodedError(ErrCodeInvalidMarketIndex, fmt.Sprintf("Catalog entry %q version %d is malformed.", pkgName, vIdx+1), nil)
		}
		ver, vErr := parseMarketVersion(vObj, pkgName, runtimeVersion, hostPlatform, manifestVersion, platforms)
		if vErr != nil {
			return ExtensionEntry{}, vErr
		}
		if seenVersions[ver.version] {
			return ExtensionEntry{}, newCodedError(ErrCodeInvalidMarketIndex, fmt.Sprintf("Catalog entry %q repeats version %s.", pkgName, ver.version), nil)
		}
		seenVersions[ver.version] = true
		parsedVersions = append(parsedVersions, ver)
	}

	// Sort descending by SemVer precedence (same as dsh-plugin-market-index).
	sort.Slice(parsedVersions, func(i, j int) bool {
		return compareSemver(parsedVersions[i].version, parsedVersions[j].version) > 0
	})

	selected := parsedVersions[0]
	for _, candidate := range parsedVersions {
		if candidate.compatible && candidate.platformChecks {
			selected = candidate
			break
		}
	}

	status := "not_installed"
	if !selected.compatible || !selected.platformChecks {
		status = "incompatible"
	}

	return ExtensionEntry{
		PackageName:      pkgName,
		Category:         CategoryMarket,
		Title:            titleEn,
		TitleZh:          titleZh,
		Description:      descEn,
		DescriptionZh:    descZh,
		Icon:             iconStr,
		Platforms:        selected.platforms,
		EnginesDSH:       selected.enginesDSH,
		ManifestVersion:  selected.manifestVer,
		Installed:        false,
		Enabled:          false,
		Status:           status,
		AvailableVersion: selected.version,
		ProbeStatus:      "unknown",
		OverlapHint:      connectorOverlapHints[pkgName],
		Official:         strings.HasPrefix(pkgName, "@deepseek-ai/dsh-"),
		SourceType:       selected.sourceType,
		SourceCommit:     selected.gitCommit,
		SourceRegistry:   selected.registry,
		SourceGitURL:     selected.gitURL,
		SourceGitPath:    selected.gitPath,
		CanUninstall:     true,
	}, nil
}

func parseMarketDSHMetadata(dshMeta map[string]any, pkgName string) (int, []string, error) {
	mv := 1
	if rawMV, ok := dshMeta["manifestVersion"]; ok && rawMV != nil {
		num, ok := rawMV.(float64)
		if !ok || num != 1 {
			return 0, nil, newCodedError(ErrCodeManifestVersionInvalid, fmt.Sprintf("Catalog entry %q declares unsupported manifestVersion.", pkgName), nil)
		}
		mv = 1
	}
	var platforms []string
	if bundleObj, ok := dshMeta["bundle"].(map[string]any); ok {
		if rawPlats, exists := bundleObj["platforms"]; exists && rawPlats != nil {
			arr, ok := rawPlats.([]any)
			if !ok || len(arr) == 0 {
				return 0, nil, newCodedError(ErrCodeUnsupportedPlatform, fmt.Sprintf("Catalog entry %q has invalid platforms metadata.", pkgName), nil)
			}
			for _, item := range arr {
				s, ok := item.(string)
				if !ok || !validNodePlatforms[s] {
					return 0, nil, newCodedError(ErrCodeUnsupportedPlatform, fmt.Sprintf("Catalog entry %q declares unknown platform %v.", pkgName, item), nil)
				}
				platforms = append(platforms, s)
			}
		}
	}
	return mv, platforms, nil
}

func parseMarketVersion(
	vObj map[string]any,
	pkgName string,
	runtimeVersion string,
	hostPlatform string,
	defaultManifestVer int,
	defaultPlatforms []string,
) (validatedMarketVersion, error) {
	verStr, _ := vObj["version"].(string)
	verStr = strings.TrimSpace(verStr)
	if !isValidExactSemver(verStr) {
		return validatedMarketVersion{}, newCodedError(ErrCodeInvalidMarketIndex, fmt.Sprintf("Catalog entry %q has an invalid version %q.", pkgName, verStr), nil)
	}
	tsFloat, ok := vObj["publishTimestamp"].(float64)
	tsInt := int64(tsFloat)
	if !ok || float64(tsInt) != tsFloat || tsInt < 0 || tsInt >= maxPublishTimestamp {
		return validatedMarketVersion{}, newCodedError(ErrCodeInvalidMarketIndex, fmt.Sprintf("Catalog entry %q version %s has an invalid publish timestamp.", pkgName, verStr), nil)
	}

	srcObj, ok := vObj["source"].(map[string]any)
	if !ok {
		return validatedMarketVersion{}, newCodedError(ErrCodeInvalidMarketIndex, fmt.Sprintf("Catalog entry %q version %s is missing source metadata.", pkgName, verStr), nil)
	}
	srcType, _ := srcObj["type"].(string)
	var registry, gitURL, gitCommit, gitPath string
	switch srcType {
	case "npm":
		if rawReg, exists := srcObj["registry"]; exists && rawReg != nil {
			regStr, ok := rawReg.(string)
			if !ok {
				return validatedMarketVersion{}, newCodedError(ErrCodeInvalidMarketIndex, fmt.Sprintf("Catalog entry %q has an invalid registry address.", pkgName), nil)
			}
			trimmedReg := strings.TrimSpace(regStr)
			u, err := url.Parse(trimmedReg)
			if err != nil || !u.IsAbs() || u.Opaque != "" || hasBackslashInURLAuthority(trimmedReg) ||
				!strings.EqualFold(u.Scheme, "https") || u.User != nil || u.RawQuery != "" || u.Fragment != "" {
				return validatedMarketVersion{}, newCodedError(ErrCodeInvalidMarketIndex, fmt.Sprintf("Catalog entry %q has an invalid registry URL.", pkgName), nil)
			}
			if hostErr := netaddr.ValidatePublicHostSyntax(u.Hostname()); hostErr != nil {
				return validatedMarketVersion{}, newCodedError(ErrCodeInvalidMarketIndex, fmt.Sprintf("Catalog entry %q registry host must be a public HTTPS hostname.", pkgName), hostErr)
			}
			u.Scheme = "https"
			registry = u.String()
		}
	case "git":
		commitStr, _ := srcObj["commit"].(string)
		if !isValidCommitSHA(commitStr) {
			return validatedMarketVersion{}, newCodedError(ErrCodeInvalidMarketIndex, fmt.Sprintf("Catalog entry %q must pin a 40-character lowercase commit hash.", pkgName), nil)
		}
		rawURL, _ := srcObj["url"].(string)
		trimmedURL := strings.TrimSpace(rawURL)
		u, err := url.Parse(trimmedURL)
		if err != nil || !u.IsAbs() || u.Opaque != "" || hasBackslashInURLAuthority(trimmedURL) ||
			!strings.EqualFold(u.Scheme, "https") || u.User != nil || u.RawQuery != "" || u.Fragment != "" ||
			!gitRepoPathRe.MatchString(u.Path) || tarballSuffixRe.MatchString(u.Path) {
			return validatedMarketVersion{}, newCodedError(ErrCodeInvalidMarketIndex, fmt.Sprintf("Catalog entry %q has an invalid repository URL.", pkgName), nil)
		}
		if hostErr := netaddr.ValidatePublicHostSyntax(u.Hostname()); hostErr != nil {
			return validatedMarketVersion{}, newCodedError(ErrCodeInvalidMarketIndex, fmt.Sprintf("Catalog entry %q repository host must be a public HTTPS hostname.", pkgName), hostErr)
		}
		u.Scheme = "https"
		if rawPath, exists := srcObj["path"]; exists && rawPath != nil {
			pStr, ok := rawPath.(string)
			if !ok || !isValidRelativePackagePath(pStr) {
				return validatedMarketVersion{}, newCodedError(ErrCodeInvalidMarketIndex, fmt.Sprintf("Catalog entry %q has an invalid package path.", pkgName), nil)
			}
			gitPath = pStr
		}
		gitURL = u.String()
		gitCommit = commitStr
	default:
		return validatedMarketVersion{}, newCodedError(ErrCodeInvalidMarketIndex, fmt.Sprintf("Catalog entry %q has unsupported source type %q.", pkgName, srcType), nil)
	}

	enginesDSH := ""
	if engObj, exists := vObj["engines"]; exists && engObj != nil {
		engMap, ok := engObj.(map[string]any)
		if !ok {
			return validatedMarketVersion{}, newCodedError(ErrCodeInvalidMarketIndex, fmt.Sprintf("Catalog entry %q has invalid engines metadata.", pkgName), nil)
		}
		if rawDSH, hasDSH := engMap["dsh"]; hasDSH && rawDSH != nil {
			s, ok := rawDSH.(string)
			s = strings.TrimSpace(s)
			if !ok || s == "" || strings.HasPrefix(s, "workspace:") || !isValidSemverRange(s) {
				return validatedMarketVersion{}, newCodedError(ErrCodeInvalidMarketIndex, fmt.Sprintf("Catalog entry %q has an invalid compatibility range.", pkgName), nil)
			}
			enginesDSH = s
		}
	}

	manifestVer := defaultManifestVer
	platforms := append([]string(nil), defaultPlatforms...)
	if vDSH, ok := vObj["dsh"].(map[string]any); ok {
		mv, plats, mErr := parseMarketDSHMetadata(vDSH, pkgName)
		if mErr != nil {
			return validatedMarketVersion{}, mErr
		}
		manifestVer = mv
		if len(plats) > 0 {
			platforms = plats
		}
	}

	compatible := true
	if enginesDSH != "" && runtimeVersion != "" {
		compatible = SatisfiesSemverRange(runtimeVersion, enginesDSH)
	}
	platformOK := validateBundlePlatforms(platforms, hostPlatform) == nil

	return validatedMarketVersion{
		version:        verStr,
		sourceType:     srcType,
		registry:       registry,
		gitURL:         gitURL,
		gitCommit:      gitCommit,
		gitPath:        gitPath,
		enginesDSH:     enginesDSH,
		compatible:     compatible,
		platforms:      platforms,
		manifestVer:    manifestVer,
		platformChecks: platformOK,
	}, nil
}

func validateMarketIcon(raw string, baseURL *url.URL) (string, error) {
	if strings.HasPrefix(raw, "data:") {
		m := dataIconRe.FindStringSubmatch(raw)
		if len(m) != 2 || m[1] == "" {
			return "", newCodedError(ErrCodeInvalidMarketIndex, "Catalog inline icon must be a valid base64 image.", nil)
		}
		decoded, err := base64.StdEncoding.DecodeString(m[1])
		if err != nil || len(decoded) > maxInlineIconBytes {
			return "", newCodedError(ErrCodeInvalidMarketIndex, "Catalog inline icon exceeds maximum allowed size.", err)
		}
		return raw, nil
	}
	ref, err := url.Parse(raw)
	if err != nil || hasBackslashInURLAuthority(raw) || strings.HasPrefix(raw, `\`) {
		return "", newCodedError(ErrCodeInvalidMarketIndex, "Catalog icon reference is invalid.", err)
	}
	resolved := baseURL.ResolveReference(ref)
	sameHost := strings.EqualFold(resolved.Host, baseURL.Host)
	if resolved.User != nil || (resolved.Scheme != "https" && (resolved.Scheme != baseURL.Scheme || !sameHost)) {
		return "", newCodedError(ErrCodeInvalidMarketIndex, "Catalog icon must resolve to HTTPS or the catalog origin.", nil)
	}
	if !sameHost {
		if hostErr := netaddr.ValidatePublicHostSyntax(resolved.Hostname()); hostErr != nil {
			return "", newCodedError(ErrCodeInvalidMarketIndex, "Catalog icon host must be a public HTTPS hostname.", hostErr)
		}
	}
	return resolved.String(), nil
}

func isValidRelativePackagePath(p string) bool {
	if p == "" {
		return false
	}
	for _, seg := range strings.Split(p, "/") {
		if seg == "" || seg == "." || seg == ".." || !pathSegmentRe.MatchString(seg) {
			return false
		}
	}
	return true
}

// --- Pure Go SemVer 2.0.0 Comparator & Range Evaluator ---

type parsedSemver struct {
	major int
	minor int
	patch int
	pre   []string
}

func parseSemver(raw string) (parsedSemver, bool) {
	m := semverExactRe.FindStringSubmatch(strings.TrimSpace(raw))
	if len(m) < 4 {
		return parsedSemver{}, false
	}
	maj, err1 := strconv.Atoi(m[1])
	minor, err2 := strconv.Atoi(m[2])
	pat, err3 := strconv.Atoi(m[3])
	if err1 != nil || err2 != nil || err3 != nil {
		return parsedSemver{}, false
	}
	var pre []string
	if len(m) >= 5 && m[4] != "" {
		pre = strings.Split(m[4], ".")
	}
	return parsedSemver{major: maj, minor: minor, patch: pat, pre: pre}, true
}

func compareSemver(a, b string) int {
	pa, okA := parseSemver(a)
	pb, okB := parseSemver(b)
	if !okA || !okB {
		return strings.Compare(a, b)
	}
	return compareParsedSemver(pa, pb)
}

func compareParsedSemver(a, b parsedSemver) int {
	if a.major != b.major {
		return cmpInt(a.major, b.major)
	}
	if a.minor != b.minor {
		return cmpInt(a.minor, b.minor)
	}
	if a.patch != b.patch {
		return cmpInt(a.patch, b.patch)
	}
	if len(a.pre) == 0 && len(b.pre) == 0 {
		return 0
	}
	if len(a.pre) == 0 {
		return 1
	}
	if len(b.pre) == 0 {
		return -1
	}
	limit := min(len(a.pre), len(b.pre))
	for i := 0; i < limit; i++ {
		if a.pre[i] == b.pre[i] {
			continue
		}
		ai, errA := strconv.Atoi(a.pre[i])
		bi, errB := strconv.Atoi(b.pre[i])
		if errA == nil && errB == nil {
			return cmpInt(ai, bi)
		}
		if errA == nil {
			return -1
		}
		if errB == nil {
			return 1
		}
		return strings.Compare(a.pre[i], b.pre[i])
	}
	return cmpInt(len(a.pre), len(b.pre))
}

func cmpInt(a, b int) int {
	if a < b {
		return -1
	}
	if a > b {
		return 1
	}
	return 0
}

func isValidSemverRange(expr string) bool {
	trimmed := strings.TrimSpace(expr)
	if trimmed == "" || strings.HasPrefix(trimmed, "workspace:") {
		return false
	}
	for _, alt := range strings.Split(trimmed, "||") {
		tokens := strings.Fields(alt)
		if len(tokens) == 0 {
			return false
		}
		for _, tok := range tokens {
			if !isValidSemverComparator(tok) {
				return false
			}
		}
	}
	return true
}

func isValidSemverComparator(tok string) bool {
	if tok == "*" || tok == "x" || tok == "X" {
		return true
	}
	body := tok
	for _, prefix := range []string{">=", "<=", ">", "<", "=", "^", "~"} {
		if strings.HasPrefix(body, prefix) {
			body = strings.TrimPrefix(body, prefix)
			break
		}
	}
	body = strings.TrimPrefix(body, "v")
	if _, ok := parseSemver(body); ok {
		return true
	}
	// Support partial ranges like ^0.3, ~1.2, 0.3.x, 1.x.
	parts := strings.Split(body, ".")
	if len(parts) < 1 || len(parts) > 3 {
		return false
	}
	for _, part := range parts {
		if part == "x" || part == "X" || part == "*" {
			continue
		}
		if _, err := strconv.Atoi(part); err != nil {
			return false
		}
	}
	return true
}

// SatisfiesSemverRange evaluates whether runtimeVersion satisfies a SemVer
// range expression (supporting `||`, AND clauses, `^`, `~`, `>=`, `<=`, `>`,
// `<`, `=`, wildcards, and prerelease tags matching dsh's includePrerelease rule).
func SatisfiesSemverRange(versionStr, rangeExpr string) bool {
	ver, ok := parseSemver(versionStr)
	if !ok {
		return false
	}
	trimmed := strings.TrimSpace(rangeExpr)
	if trimmed == "" || strings.HasPrefix(trimmed, "workspace:") {
		return false
	}
	for _, alt := range strings.Split(trimmed, "||") {
		tokens := strings.Fields(alt)
		if len(tokens) == 0 {
			continue
		}
		allMatch := true
		for _, tok := range tokens {
			if !matchesSemverComparator(ver, tok) {
				allMatch = false
				break
			}
		}
		if allMatch {
			return true
		}
	}
	return false
}

func matchesSemverComparator(ver parsedSemver, tok string) bool {
	if tok == "*" || tok == "x" || tok == "X" {
		return true
	}
	op := "="
	body := tok
	for _, prefix := range []string{">=", "<=", ">", "<", "=", "^", "~"} {
		if strings.HasPrefix(body, prefix) {
			op = prefix
			body = strings.TrimPrefix(body, prefix)
			break
		}
	}
	body = strings.TrimPrefix(body, "v")

	if target, ok := parseSemver(body); ok {
		switch op {
		case "=":
			return compareParsedSemver(ver, target) == 0
		case ">=":
			return compareParsedSemver(ver, target) >= 0
		case "<=":
			return compareParsedSemver(ver, target) <= 0
		case ">":
			return compareParsedSemver(ver, target) > 0
		case "<":
			return compareParsedSemver(ver, target) < 0
		case "^":
			if compareParsedSemver(ver, target) < 0 {
				return false
			}
			var upper parsedSemver
			if target.major > 0 {
				upper = parsedSemver{major: target.major + 1}
			} else if target.minor > 0 {
				upper = parsedSemver{major: 0, minor: target.minor + 1}
			} else {
				upper = parsedSemver{major: 0, minor: 0, patch: target.patch + 1}
			}
			return compareParsedSemver(ver, upper) < 0
		case "~":
			if compareParsedSemver(ver, target) < 0 {
				return false
			}
			upper := parsedSemver{major: target.major, minor: target.minor + 1}
			return compareParsedSemver(ver, upper) < 0
		}
	}

	// Partial wildcards: e.g. 0.3.x, ^0.3, ~0.3, 1.x
	parts := strings.Split(body, ".")
	if len(parts) < 1 || len(parts) > 3 {
		return false
	}
	maj, errMaj := strconv.Atoi(parts[0])
	if errMaj != nil {
		return parts[0] == "*" || parts[0] == "x" || parts[0] == "X"
	}
	if len(parts) == 1 || parts[1] == "*" || parts[1] == "x" || parts[1] == "X" {
		switch op {
		case "=", "^", "~":
			return ver.major == maj
		case ">=":
			return ver.major >= maj
		case "<=":
			return ver.major <= maj
		case ">":
			return ver.major > maj
		case "<":
			return ver.major < maj
		}
	}
	minV, errMin := strconv.Atoi(parts[1])
	if errMin != nil {
		return false
	}
	low := parsedSemver{major: maj, minor: minV, patch: 0}
	switch op {
	case "=", "~":
		return ver.major == maj && ver.minor == minV
	case "^":
		if compareParsedSemver(ver, low) < 0 {
			return false
		}
		if maj > 0 {
			return ver.major == maj
		}
		return ver.major == 0 && ver.minor == minV
	case ">=":
		return compareParsedSemver(ver, low) >= 0
	case "<=":
		return ver.major < maj || (ver.major == maj && ver.minor <= minV)
	case ">":
		return ver.major > maj || (ver.major == maj && ver.minor > minV)
	case "<":
		return compareParsedSemver(ver, low) < 0
	}
	return false
}

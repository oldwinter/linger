package updater

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"runtime"
	"strings"
	"time"
)

type githubReleasePayload struct {
	TagName     string               `json:"tag_name"`
	Name        string               `json:"name"`
	Body        string               `json:"body"`
	HTMLURL     string               `json:"html_url"`
	Draft       bool                 `json:"draft"`
	Prerelease  bool                 `json:"prerelease"`
	PublishedAt string               `json:"published_at"`
	Assets      []githubAssetPayload `json:"assets"`
}

type githubAssetPayload struct {
	Name               string `json:"name"`
	Size               int64  `json:"size"`
	ContentType        string `json:"content_type"`
	BrowserDownloadURL string `json:"browser_download_url"`
}

// CheckResult carries the parsed GitHub Releases response and HTTP ETag metadata.
type CheckResult struct {
	Release     *ReleaseInfo
	ETag        string
	NotModified bool
}

// FetchLatestRelease queries endpointURL (GitHub Releases /releases/latest)
// with conditional ETag caching, matches an ABI-compatible Android APK (defaulting
// to the slim track), and resolves the expected SHA-256 from SHA256SUMS.txt when present.
func FetchLatestRelease(
	ctx context.Context,
	client *http.Client,
	endpointURL string,
	appVersion string,
	etag string,
	cachedRelease *ReleaseInfo,
	supportedABIs []string,
	strictABI bool,
	allowHTTP bool,
) (CheckResult, error) {
	return FetchLatestReleaseForProfile(
		ctx,
		client,
		endpointURL,
		appVersion,
		etag,
		cachedRelease,
		supportedABIs,
		strictABI,
		false,
		allowHTTP,
	)
}

// FetchLatestReleaseForProfile queries endpointURL with conditional ETag caching,
// preserving the caller's Android build variant (preferring offline-full when
// preferOfflineFull is true and surfacing VariantFallbackToSlim if only slim is published).
func FetchLatestReleaseForProfile(
	ctx context.Context,
	client *http.Client,
	endpointURL string,
	appVersion string,
	etag string,
	cachedRelease *ReleaseInfo,
	supportedABIs []string,
	strictABI bool,
	preferOfflineFull bool,
	allowHTTP bool,
) (CheckResult, error) {
	if err := ValidateURL(endpointURL, allowHTTP); err != nil {
		return CheckResult{}, err
	}
	httpClient := newSafeHTTPClient(client, allowHTTP, 20*time.Second)

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpointURL, nil)
	if err != nil {
		return CheckResult{}, newUpdateError(ErrCodeNetwork, "failed to construct update check request", err)
	}
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("X-GitHub-Api-Version", "2022-11-28")
	req.Header.Set("User-Agent", userAgentString(appVersion))

	// Only send If-None-Match when we hold a cached release to return on HTTP 304.
	if strings.TrimSpace(etag) != "" && cachedRelease != nil {
		req.Header.Set("If-None-Match", strings.TrimSpace(etag))
	}

	resp, err := httpClient.Do(req)
	if err != nil {
		if errors.Is(err, context.Canceled) {
			return CheckResult{}, newUpdateError(ErrCodeCanceled, "update check canceled", err)
		}
		var ue *UpdateError
		if errors.As(err, &ue) {
			return CheckResult{}, ue
		}
		return CheckResult{}, newUpdateError(ErrCodeNetwork, fmt.Sprintf("unable to reach GitHub Releases: %v", err), err)
	}
	defer resp.Body.Close()

	respETag := strings.TrimSpace(resp.Header.Get("ETag"))
	if resp.StatusCode == http.StatusNotModified {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		if cachedRelease == nil {
			return CheckResult{}, newUpdateError(ErrCodeInvalidRelease, "received 304 Not Modified without cached release metadata", nil)
		}
		if respETag == "" {
			respETag = strings.TrimSpace(etag)
		}
		return CheckResult{
			Release:     cachedRelease.Clone(),
			ETag:        respETag,
			NotModified: true,
		}, nil
	}

	if resp.StatusCode == http.StatusTooManyRequests ||
		(resp.StatusCode == http.StatusForbidden && resp.Header.Get("X-RateLimit-Remaining") == "0") {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		return CheckResult{}, newUpdateError(ErrCodeRateLimited, "GitHub API rate limit exceeded; try again later", nil)
	}
	if resp.StatusCode == http.StatusNotFound {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		return CheckResult{}, newUpdateError(ErrCodeInvalidRelease, "no published release found", nil)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		return CheckResult{}, newUpdateError(ErrCodeNetwork, fmt.Sprintf("GitHub Releases returned HTTP %d", resp.StatusCode), nil)
	}

	const maxReleaseBodyBytes int64 = 4 * 1024 * 1024
	rawBody, err := io.ReadAll(io.LimitReader(resp.Body, maxReleaseBodyBytes+1))
	if err != nil {
		return CheckResult{}, newUpdateError(ErrCodeNetwork, "failed to read GitHub Releases response", err)
	}
	if int64(len(rawBody)) > maxReleaseBodyBytes {
		return CheckResult{}, newUpdateError(ErrCodeFileTooLarge, "GitHub Releases response exceeds maximum allowed size", nil)
	}

	var payload githubReleasePayload
	if err := json.Unmarshal(rawBody, &payload); err != nil {
		return CheckResult{}, newUpdateError(ErrCodeInvalidRelease, "failed to parse GitHub Releases response", err)
	}
	if payload.Draft || payload.Prerelease {
		return CheckResult{}, newUpdateError(ErrCodeInvalidRelease, "latest release payload is a draft or prerelease", nil)
	}

	ver, err := ParseVersion(payload.TagName)
	if err != nil {
		return CheckResult{}, newUpdateError(ErrCodeInvalidRelease, fmt.Sprintf("invalid release tag %q", payload.TagName), err)
	}

	assets := make([]ReleaseAsset, 0, len(payload.Assets))
	checksumsURL := ""
	for _, a := range payload.Assets {
		name := strings.TrimSpace(a.Name)
		dlURL := strings.TrimSpace(a.BrowserDownloadURL)
		if name == "" || dlURL == "" {
			continue
		}
		assets = append(assets, ReleaseAsset{
			Name:        name,
			DownloadURL: dlURL,
			Size:        a.Size,
			ContentType: strings.TrimSpace(a.ContentType),
		})
		if isChecksumsAssetName(name) && checksumsURL == "" {
			checksumsURL = dlURL
		}
	}

	apkMatch := MatchAPKAssetForProfile(assets, supportedABIs, strictABI, preferOfflineFull)
	if preferOfflineFull && apkMatch.FallbackToSlim {
		if companionMatch, companionChecksums, ok := fetchCompanionOfflineFullAsset(
			ctx,
			httpClient,
			endpointURL,
			strings.TrimSpace(payload.TagName),
			appVersion,
			supportedABIs,
			strictABI,
			allowHTTP,
		); ok {
			apkMatch = companionMatch
			if companionChecksums != "" {
				checksumsURL = companionChecksums
			}
		}
	}
	apkAsset := apkMatch.Asset

	var publishedAt time.Time
	if strings.TrimSpace(payload.PublishedAt) != "" {
		if ts, parseErr := time.Parse(time.RFC3339, strings.TrimSpace(payload.PublishedAt)); parseErr == nil {
			publishedAt = ts.UTC()
		}
	}

	htmlURL := strings.TrimSpace(payload.HTMLURL)
	if htmlURL == "" || ValidateURL(htmlURL, false) != nil {
		htmlURL = DefaultReleasePageURL
	}
	displayName := strings.TrimSpace(payload.Name)
	if displayName == "" {
		displayName = "LingerX " + ver.String()
	}

	rel := &ReleaseInfo{
		TagName:               strings.TrimSpace(payload.TagName),
		Version:               ver.String(),
		Name:                  displayName,
		Body:                  strings.TrimSpace(payload.Body),
		HTMLURL:               htmlURL,
		PublishedAt:           publishedAt,
		Prerelease:            payload.Prerelease,
		APKAsset:              apkAsset,
		APKVariant:            apkMatch.Variant,
		VariantFallbackToSlim: apkMatch.FallbackToSlim,
		ChecksumsURL:          checksumsURL,
	}

	// Best-effort prefetch of SHA256SUMS.txt during check; DownloadAndInstall
	// will strictly re-fetch and fail closed if ChecksumsURL is set but ExpectedSHA256 is empty.
	if apkAsset != nil && checksumsURL != "" {
		if sum, sumErr := FetchExpectedSHA256(ctx, httpClient, checksumsURL, apkAsset.Name, appVersion, allowHTTP); sumErr == nil {
			rel.ExpectedSHA256 = sum
		}
	}

	return CheckResult{
		Release:     rel,
		ETag:        respETag,
		NotModified: false,
	}, nil
}

// fetchCompanionOfflineFullAsset probes the Plan A companion packs prerelease
// (`/releases/tags/packs-<tag>`) when an offline-full Android build checks a
// slim-only main `/releases/latest` release. Returns ok=false on any miss or
// error so the caller keeps the standard slim fallback gracefully.
func fetchCompanionOfflineFullAsset(
	ctx context.Context,
	httpClient *http.Client,
	latestEndpointURL string,
	tagName string,
	appVersion string,
	supportedABIs []string,
	strictABI bool,
	allowHTTP bool,
) (APKMatchResult, string, bool) {
	trimmedEndpoint := strings.TrimRight(strings.TrimSpace(latestEndpointURL), "/")
	if !strings.HasSuffix(trimmedEndpoint, "/releases/latest") || tagName == "" || strings.HasPrefix(tagName, "packs-") {
		return APKMatchResult{}, "", false
	}
	companionURL := strings.TrimSuffix(trimmedEndpoint, "/releases/latest") + "/releases/tags/packs-" + tagName
	if err := ValidateURL(companionURL, allowHTTP); err != nil {
		return APKMatchResult{}, "", false
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, companionURL, nil)
	if err != nil {
		return APKMatchResult{}, "", false
	}
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("X-GitHub-Api-Version", "2022-11-28")
	req.Header.Set("User-Agent", userAgentString(appVersion))

	resp, err := httpClient.Do(req)
	if err != nil {
		return APKMatchResult{}, "", false
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		return APKMatchResult{}, "", false
	}
	const maxReleaseBodyBytes int64 = 4 * 1024 * 1024
	rawBody, err := io.ReadAll(io.LimitReader(resp.Body, maxReleaseBodyBytes+1))
	if err != nil || int64(len(rawBody)) > maxReleaseBodyBytes {
		return APKMatchResult{}, "", false
	}
	var payload githubReleasePayload
	if err := json.Unmarshal(rawBody, &payload); err != nil || payload.Draft {
		return APKMatchResult{}, "", false
	}
	assets := make([]ReleaseAsset, 0, len(payload.Assets))
	checksumsURL := ""
	for _, a := range payload.Assets {
		name := strings.TrimSpace(a.Name)
		dlURL := strings.TrimSpace(a.BrowserDownloadURL)
		if name == "" || dlURL == "" {
			continue
		}
		assets = append(assets, ReleaseAsset{
			Name:        name,
			DownloadURL: dlURL,
			Size:        a.Size,
			ContentType: strings.TrimSpace(a.ContentType),
		})
		if isChecksumsAssetName(name) && checksumsURL == "" {
			checksumsURL = dlURL
		}
	}
	matched := MatchAPKAssetForProfile(assets, supportedABIs, strictABI, true)
	if matched.Asset == nil || matched.Variant != BuildProfileOfflineFull || matched.FallbackToSlim {
		return APKMatchResult{}, "", false
	}
	return matched, checksumsURL, true
}

// FetchExpectedSHA256 downloads SHA256SUMS.txt and extracts the expected 64-char hex digest for assetName.
func FetchExpectedSHA256(
	ctx context.Context,
	client *http.Client,
	checksumsURL string,
	assetName string,
	appVersion string,
	allowHTTP bool,
) (string, error) {
	if err := ValidateURL(checksumsURL, allowHTTP); err != nil {
		return "", err
	}
	httpClient := newSafeHTTPClient(client, allowHTTP, 15*time.Second)

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, checksumsURL, nil)
	if err != nil {
		return "", newUpdateError(ErrCodeChecksumFetch, "failed to create SHA256SUMS request", err)
	}
	req.Header.Set("User-Agent", userAgentString(appVersion))

	resp, err := httpClient.Do(req)
	if err != nil {
		if errors.Is(err, context.Canceled) {
			return "", newUpdateError(ErrCodeCanceled, "checksum fetch canceled", err)
		}
		var ue *UpdateError
		if errors.As(err, &ue) {
			return "", ue
		}
		return "", newUpdateError(ErrCodeChecksumFetch, fmt.Sprintf("failed to download SHA256SUMS.txt: %v", err), err)
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		return "", newUpdateError(ErrCodeChecksumFetch, fmt.Sprintf("SHA256SUMS.txt returned HTTP %d", resp.StatusCode), nil)
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, DefaultMaxChecksumsBytes+1))
	if err != nil {
		return "", newUpdateError(ErrCodeChecksumFetch, "failed to read SHA256SUMS.txt", err)
	}
	if int64(len(data)) > DefaultMaxChecksumsBytes {
		return "", newUpdateError(ErrCodeFileTooLarge, "SHA256SUMS.txt exceeds maximum allowed size", nil)
	}

	digest, ok := ParseSHA256Sums(string(data), assetName)
	if !ok {
		return "", newUpdateError(ErrCodeChecksumFetch, fmt.Sprintf("no SHA-256 entry found for %s in SHA256SUMS.txt", assetName), nil)
	}
	return digest, nil
}

// ParseSHA256Sums extracts the lowercase 64-character SHA-256 hex digest for assetName
// from standard sha256sum output ("<hash>  <filename>" or "<hash> *<filename>").
// Entries containing path traversal or directory prefixes are rejected, and
// conflicting duplicate entries for the same asset fail closed.
func ParseSHA256Sums(content, assetName string) (string, bool) {
	want, ok := sanitizeChecksumFilename(assetName)
	if !ok {
		return "", false
	}
	sc := bufio.NewScanner(strings.NewReader(content))
	sc.Buffer(make([]byte, 0, 64*1024), int(DefaultMaxChecksumsBytes)+1)
	var (
		matchedDigest string
		found         bool
	)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) < 2 {
			continue
		}
		digest := strings.ToLower(fields[0])
		if !isHexSHA256(digest) {
			continue
		}
		// Preserve spaces in filenames after the digest separator.
		rest := strings.TrimSpace(line[len(fields[0]):])
		rest = strings.TrimPrefix(rest, "*")
		rest = strings.TrimPrefix(rest, "./")
		entryName, entryOK := sanitizeChecksumFilename(rest)
		if !entryOK {
			continue
		}
		if entryName == want {
			if found && matchedDigest != digest {
				return "", false
			}
			matchedDigest = digest
			found = true
		}
	}
	if sc.Err() != nil {
		return "", false
	}
	return matchedDigest, found
}

// sanitizeChecksumFilename validates that name is a plain release filename
// without directory separators, path traversal segments, or control characters,
// returning its canonical lowercase form.
func sanitizeChecksumFilename(name string) (string, bool) {
	trimmed := strings.TrimSpace(name)
	if trimmed == "" || trimmed == "." || trimmed == ".." {
		return "", false
	}
	if strings.ContainsAny(trimmed, "/\\") || strings.Contains(trimmed, "..") {
		return "", false
	}
	for i := 0; i < len(trimmed); i++ {
		if trimmed[i] < 0x20 || trimmed[i] == 0x7f {
			return "", false
		}
	}
	return strings.ToLower(trimmed), true
}

// APKMatchResult captures the matched Android base APK along with its build variant
// and whether an offline-full build had to fall back to a slim APK.
type APKMatchResult struct {
	Asset          *ReleaseAsset
	Variant        string
	FallbackToSlim bool
}

// MatchAPKAsset selects the best Android base APK asset for supportedABIs,
// excluding companion split APKs (such as on-demand voice-pack and infer-pack
// splits) and preferring the default slim base APK over companion offline-full
// APKs. When strictABI is true (Android runtime), APKs targeting an
// incompatible ABI are rejected.
func MatchAPKAsset(assets []ReleaseAsset, supportedABIs []string, strictABI bool) *ReleaseAsset {
	return MatchAPKAssetForProfile(assets, supportedABIs, strictABI, false).Asset
}

// MatchAPKAssetForProfile selects the best Android base APK asset for supportedABIs
// while preserving the running build's packaging variant. When preferOfflineFull is
// true, matching offline-full APKs are selected first; if none are published for a
// compatible ABI, it falls back to slim APKs with FallbackToSlim set to true so the
// UI can warn the user before removing bundled voice native libraries.
func MatchAPKAssetForProfile(assets []ReleaseAsset, supportedABIs []string, strictABI bool, preferOfflineFull bool) APKMatchResult {
	var (
		standard    []ReleaseAsset
		offlineFull []ReleaseAsset
	)
	for _, a := range assets {
		low := strings.ToLower(strings.TrimSpace(a.Name))
		if !strings.HasSuffix(low, ".apk") {
			continue
		}
		if isCompanionSplitAPKName(low) {
			continue
		}
		if isOfflineFullAPKName(low) {
			offlineFull = append(offlineFull, a)
			continue
		}
		standard = append(standard, a)
	}
	if preferOfflineFull {
		if matched := matchAPKFromList(offlineFull, supportedABIs, strictABI); matched != nil {
			return APKMatchResult{
				Asset:          matched,
				Variant:        BuildProfileOfflineFull,
				FallbackToSlim: false,
			}
		}
		if matched := matchAPKFromList(standard, supportedABIs, strictABI); matched != nil {
			return APKMatchResult{
				Asset:          matched,
				Variant:        BuildProfileSlim,
				FallbackToSlim: true,
			}
		}
		return APKMatchResult{}
	}
	if matched := matchAPKFromList(standard, supportedABIs, strictABI); matched != nil {
		return APKMatchResult{
			Asset:          matched,
			Variant:        BuildProfileSlim,
			FallbackToSlim: false,
		}
	}
	if matched := matchAPKFromList(offlineFull, supportedABIs, strictABI); matched != nil {
		return APKMatchResult{
			Asset:          matched,
			Variant:        BuildProfileOfflineFull,
			FallbackToSlim: false,
		}
	}
	return APKMatchResult{}
}

func matchAPKFromList(apks []ReleaseAsset, supportedABIs []string, strictABI bool) *ReleaseAsset {
	if len(apks) == 0 {
		return nil
	}

	// 1. Prefer an APK matching the highest-priority supported ABI.
	for _, abi := range supportedABIs {
		var fallbackMatch *ReleaseAsset
		for i := range apks {
			if assetMatchesABI(apks[i].Name, abi) {
				if strings.Contains(strings.ToLower(apks[i].Name), "android") {
					cp := apks[i]
					return &cp
				}
				if fallbackMatch == nil {
					cp := apks[i]
					fallbackMatch = &cp
				}
			}
		}
		if fallbackMatch != nil {
			return fallbackMatch
		}
	}

	// 2. Accept a universal APK or a generic APK without an explicit incompatible ABI tag.
	for i := range apks {
		low := strings.ToLower(apks[i].Name)
		if hasToken(low, "universal") {
			cp := apks[i]
			return &cp
		}
	}
	for i := range apks {
		if !assetHasExplicitABI(apks[i].Name) {
			cp := apks[i]
			return &cp
		}
	}

	// 3. On non-Android platforms (strictABI == false), surface the primary Android arm64
	// or first APK purely for informational display alongside the GitHub Release link.
	if !strictABI {
		for i := range apks {
			if assetMatchesABI(apks[i].Name, "arm64-v8a") {
				cp := apks[i]
				return &cp
			}
		}
		cp := apks[0]
		return &cp
	}

	return nil
}

func isChecksumsAssetName(name string) bool {
	low := strings.ToLower(strings.TrimSpace(name))
	return low == "sha256sums.txt" || low == "sha256sums"
}

func isCompanionSplitAPKName(lowerName string) bool {
	return hasToken(lowerName, "voice-pack") ||
		hasToken(lowerName, "voice_pack") ||
		hasToken(lowerName, "infer-pack") ||
		hasToken(lowerName, "infer_pack") ||
		hasToken(lowerName, "split")
}

func isOfflineFullAPKName(lowerName string) bool {
	return hasToken(lowerName, "offline-full") ||
		hasToken(lowerName, "offline_full")
}

func isHexSHA256(s string) bool {
	if len(s) != 64 {
		return false
	}
	for i := 0; i < len(s); i++ {
		ch := s[i]
		if !((ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f')) {
			return false
		}
	}
	return true
}

func abiAliases(abi string) []string {
	switch strings.ToLower(strings.TrimSpace(abi)) {
	case "arm64-v8a", "arm64", "aarch64":
		return []string{"arm64-v8a", "arm64", "aarch64"}
	case "armeabi-v7a", "armv7a", "armv7", "arm":
		return []string{"armeabi-v7a", "armv7a", "armv7", "arm32"}
	case "x86_64", "x86-64", "amd64", "x64":
		return []string{"x86_64", "x86-64", "amd64", "x64"}
	case "x86", "386", "i686":
		return []string{"x86", "386", "i686"}
	default:
		norm := strings.ToLower(strings.TrimSpace(abi))
		if norm == "" {
			return nil
		}
		return []string{norm}
	}
}

func assetMatchesABI(name, abi string) bool {
	low := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(name), ".apk"))
	for _, alias := range abiAliases(abi) {
		if hasToken(low, alias) {
			return true
		}
	}
	return false
}

func assetHasExplicitABI(name string) bool {
	for _, abi := range []string{"arm64-v8a", "armeabi-v7a", "x86_64", "x86"} {
		if assetMatchesABI(name, abi) {
			return true
		}
	}
	return false
}

// hasToken checks whether marker appears in s bounded by non-alphanumeric separators
// (and not embedded inside a longer ABI token such as "x86" inside "x86_64" or "x86-64").
func hasToken(s, marker string) bool {
	if s == "" || marker == "" {
		return false
	}
	offset := 0
	for {
		idx := strings.Index(s[offset:], marker)
		if idx < 0 {
			return false
		}
		start := offset + idx
		end := start + len(marker)
		leftOK := start == 0 || isTokenSep(s[start-1])
		rightOK := end == len(s) || isTokenSep(s[end])
		if leftOK && rightOK {
			// Guard "x86" from matching "x86_64" or "x86-64".
			if marker == "x86" && end+3 <= len(s) && (s[end:end+3] == "_64" || s[end:end+3] == "-64") {
				offset = end
				continue
			}
			return true
		}
		offset = start + 1
	}
}

func isTokenSep(ch byte) bool {
	return !((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9'))
}

func userAgentString(appVersion string) string {
	ver := NormalizeVersion(appVersion)
	if ver == "" {
		ver = EffectiveBuildVersion()
	}
	return fmt.Sprintf("LingerX-Mobile/%s (%s/%s)", ver, runtime.GOOS, runtime.GOARCH)
}

func newSafeHTTPClient(base *http.Client, allowHTTP bool, timeout time.Duration) *http.Client {
	var transport http.RoundTripper
	if base != nil {
		transport = base.Transport
		if base.Timeout > 0 {
			timeout = base.Timeout
		}
	}
	return &http.Client{
		Transport: transport,
		Timeout:   timeout,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= 10 {
				return newUpdateError(ErrCodeNetwork, "too many redirects while downloading update", nil)
			}
			if req.URL == nil {
				return newUpdateError(ErrCodeInsecureURL, "redirect target URL is empty", nil)
			}
			// Never allow an HTTPS -> HTTP scheme downgrade across redirects even
			// when allowHTTP is enabled for local HTTP test endpoints.
			hopAllowHTTP := allowHTTP
			for _, prev := range via {
				if prev != nil && prev.URL != nil && strings.EqualFold(prev.URL.Scheme, "https") {
					hopAllowHTTP = false
					break
				}
			}
			if err := ValidateURL(req.URL.String(), hopAllowHTTP); err != nil {
				return err
			}
			if len(via) > 0 {
				if ua := via[0].Header.Get("User-Agent"); ua != "" && req.Header.Get("User-Agent") == "" {
					req.Header.Set("User-Agent", ua)
				}
			}
			return nil
		},
	}
}

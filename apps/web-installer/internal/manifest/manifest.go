package manifest

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"math/big"
	"net/netip"
	"net/url"
	"path"
	"regexp"
	"runtime"
	"sort"
	"strings"
)

const (
	// DefaultFeedURL is the default LingerX GitHub Releases feed.
	DefaultFeedURL = "https://github.com/oldwinter/linger/releases"
	// ReleaseTagPrefix matches apps/desktop/src/main/update-manifest.ts.
	ReleaseTagPrefix = "v"
	// ManifestFile is the Schema 2 Desktop Shell manifest filename.
	ManifestFile = "manifest.json"
	// SignatureFile is the Schema 2 Ed25519 signature filename.
	SignatureFile = "manifest.json.sig"
	// AppManifestFile is the Schema 3 V2 App Bundle manifest filename.
	AppManifestFile = "app-manifest.json"
	// AppSignatureFile is the Schema 3 Ed25519 signature filename.
	AppSignatureFile = "app-manifest.json.sig"
	// MaxManifestBytes caps manifest downloads to 1 MiB.
	MaxManifestBytes = 1 * 1024 * 1024
	// MaxSignatureBytes caps signature downloads to 64 KiB.
	MaxSignatureBytes = 64 * 1024
)

// DefaultPublicKeyPEM is the built-in LingerX release Ed25519 public key.
// It matches UPDATE_PUBLIC_KEY in apps/desktop/src/main/update-manifest.ts.
const DefaultPublicKeyPEM = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAWLMTyNYGKXGTauGyWI58wfECwYhrEOjtce9CHEbKh/0=
-----END PUBLIC KEY-----`

// InstallMode selects the default component profile for first-time installation.
type InstallMode string

const (
	// ModeSimple installs only the minimal core required for Simple Mode.
	ModeSimple InstallMode = "simple"
	// ModeExpert installs Simple Mode core plus optional Expert Mode extensions.
	ModeExpert InstallMode = "expert"
)

// ParseInstallMode validates an install mode string.
func ParseInstallMode(raw string) (InstallMode, error) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "", string(ModeSimple):
		return ModeSimple, nil
	case string(ModeExpert):
		return ModeExpert, nil
	default:
		return "", fmt.Errorf("invalid install mode %q: expected simple or expert", raw)
	}
}

// HostTarget returns the LingerX platform target string for the current OS/arch.
func HostTarget() string {
	return TargetFor(runtime.GOOS, runtime.GOARCH)
}

// TargetFor converts Go GOOS/GOARCH values into LingerX release target names.
func TargetFor(goos, goarch string) string {
	platform := goos
	if platform == "windows" {
		platform = "win32"
	}
	arch := goarch
	if arch == "amd64" {
		arch = "x64"
	}
	return platform + "-" + arch
}

var (
	versionRe          = regexp.MustCompile(`^\d+\.\d+\.\d+(-[0-9A-Za-z][0-9A-Za-z.-]*)?$`)
	sha256Re           = regexp.MustCompile(`^[0-9a-f]{64}$`)
	safeArtifactIDRe   = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`)
	safeComponentIDRe  = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{0,63}$`)
	safeHashIDRe       = regexp.MustCompile(`^(?:sha256:)?[A-Za-z0-9._-]{1,128}$`)
	safePackageFileRe  = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$`)
	ed25519SigBase64Re = regexp.MustCompile(`^[A-Za-z0-9+/]{85}[AQgw](?:==)?$`)
	relBundlePathRe    = regexp.MustCompile(`^bundles/[A-Za-z0-9._/-]+$`)
	relArtifactPathRe  = regexp.MustCompile(`^[A-Za-z0-9._-]+(?:/[A-Za-z0-9._-]+)*$`)
	numericSegmentRe   = regexp.MustCompile(`^\d+$`)
)

var forbiddenKeys = map[string]struct{}{
	"__proto__":   {},
	"constructor": {},
	"prototype":   {},
}

// Error is returned when manifest signature verification or schema validation fails.
type Error struct {
	Code    string
	Message string
}

func (e *Error) Error() string {
	if e == nil {
		return ""
	}
	return fmt.Sprintf("manifest %s: %s", e.Code, e.Message)
}

// FeedURLs holds a manifest URL and its companion detached Ed25519 signature URL.
type FeedURLs struct {
	ManifestURL  string
	SignatureURL string
	FeedBase     string
}

// ResolveFeedURLs resolves Schema 2 manifest.json and manifest.json.sig URLs for
// the given feed and release channel, matching desktopFeedUrls in update-manifest.ts.
func ResolveFeedURLs(feed, channel string) (FeedURLs, error) {
	base, err := normalizeBaseURL(feed)
	if err != nil {
		return FeedURLs{}, err
	}
	ch := resolveDesktopChannel(channel)
	if ch == "latest" {
		dir := base + "latest/download/"
		return FeedURLs{
			ManifestURL:  dir + ManifestFile,
			SignatureURL: dir + SignatureFile,
			FeedBase:     base,
		}, nil
	}
	parsed, err := url.Parse(base)
	if err != nil {
		return FeedURLs{}, fmt.Errorf("parse feed url: %w", err)
	}
	var dir string
	if isGitHubReleasesURL(parsed) {
		dir = base + "download/desktop-channel-" + ch + "/"
	} else {
		dir = base + "channels/" + ch + "/"
	}
	return FeedURLs{
		ManifestURL:  dir + ManifestFile,
		SignatureURL: dir + SignatureFile,
		FeedBase:     base,
	}, nil
}

// ResolveAppManifestFeedURLs resolves Schema 3 app-manifest.json and .sig URLs.
func ResolveAppManifestFeedURLs(feed, channel string) (FeedURLs, error) {
	base, err := normalizeBaseURL(feed)
	if err != nil {
		return FeedURLs{}, err
	}
	ch := resolveBundleChannel(channel)
	parsed, err := url.Parse(base)
	if err != nil {
		return FeedURLs{}, fmt.Errorf("parse feed url: %w", err)
	}
	var dir string
	if isGitHubReleasesURL(parsed) {
		dir = base + "download/channel-" + ch + "/"
	} else {
		dir = base + "channels/" + ch + "/"
	}
	return FeedURLs{
		ManifestURL:  dir + AppManifestFile,
		SignatureURL: dir + AppSignatureFile,
		FeedBase:     base,
	}, nil
}

// ResolveDirectManifestURLs builds FeedURLs from an explicit --manifest-url and
// optional --signature-url, inferring the feed base for relative artifact URLs.
func ResolveDirectManifestURLs(manifestURL, signatureURL, feedFallback string) (FeedURLs, error) {
	mURL := strings.TrimSpace(manifestURL)
	if mURL == "" {
		return FeedURLs{}, errors.New("manifest URL is required")
	}
	parsed, err := url.Parse(mURL)
	if err != nil || parsed.Host == "" {
		return FeedURLs{}, fmt.Errorf("invalid manifest URL %q", manifestURL)
	}
	sigURL := strings.TrimSpace(signatureURL)
	if sigURL == "" {
		sigURL = mURL + ".sig"
	}
	feedBase := strings.TrimSpace(feedFallback)
	if feedBase == "" {
		feedBase = inferFeedBase(parsed)
	} else {
		feedBase, err = normalizeBaseURL(feedBase)
		if err != nil {
			return FeedURLs{}, err
		}
	}
	return FeedURLs{
		ManifestURL:  mURL,
		SignatureURL: sigURL,
		FeedBase:     feedBase,
	}, nil
}

func inferFeedBase(parsed *url.URL) string {
	cloned := *parsed
	cloned.RawQuery = ""
	cloned.Fragment = ""
	dir := path.Dir(cloned.Path)
	if dir == "." || dir == "/" {
		cloned.Path = "/"
		return cloned.String()
	}
	// Strip known release manifest subdirectories to recover the feed root.
	for _, marker := range []string{"/latest/download", "/download/desktop-channel-", "/download/channel-", "/channels/"} {
		if idx := strings.Index(dir, marker); idx >= 0 {
			prefix := dir[:idx]
			if prefix == "" {
				cloned.Path = "/"
			} else {
				cloned.Path = strings.TrimRight(prefix, "/") + "/"
			}
			return cloned.String()
		}
	}
	cloned.Path = strings.TrimRight(dir, "/") + "/"
	return cloned.String()
}

func resolveDesktopChannel(channel string) string {
	switch strings.ToLower(strings.TrimSpace(channel)) {
	case "daily", "beta":
		return "daily"
	case "latest", "canary":
		return "latest"
	default:
		return "stable"
	}
}

func resolveBundleChannel(channel string) string {
	switch strings.ToLower(strings.TrimSpace(channel)) {
	case "beta", "daily":
		return "beta"
	case "canary", "latest":
		return "canary"
	default:
		return "stable"
	}
}

func isGitHubReleasesURL(u *url.URL) bool {
	if !strings.EqualFold(u.Hostname(), "github.com") {
		return false
	}
	p := strings.TrimRight(u.Path, "/")
	return strings.HasSuffix(p, "/releases")
}

func normalizeBaseURL(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", errors.New("feed URL is required")
	}
	u, err := url.Parse(trimmed)
	if err != nil || u.Host == "" {
		return "", fmt.Errorf("invalid feed URL %q", raw)
	}
	if !strings.HasSuffix(trimmed, "/") {
		trimmed += "/"
	}
	return trimmed, nil
}

// IsValidVersion reports whether version matches LingerX's semver grammar.
func IsValidVersion(version string) bool {
	return versionRe.MatchString(version)
}

// CompareVersions compares two semantic versions matching compareVersions in
// apps/desktop/src/main/update-manifest.ts.
// Returns >0 if a > b, <0 if a < b, 0 if equal.
func CompareVersions(a, b string) int {
	coreA, preA, hasPreA := strings.Cut(a, "-")
	coreB, preB, hasPreB := strings.Cut(b, "-")
	pa := strings.Split(coreA, ".")
	pb := strings.Split(coreB, ".")
	for i := 0; i < 3; i++ {
		sa := "0"
		if i < len(pa) {
			sa = pa[i]
		}
		sb := "0"
		if i < len(pb) {
			sb = pb[i]
		}
		if diff := compareNumericSegments(sa, sb); diff != 0 {
			return diff
		}
	}
	if !hasPreA || !hasPreB {
		switch {
		case !hasPreA && !hasPreB:
			return 0
		case !hasPreA:
			return 1
		default:
			return -1
		}
	}
	ia := strings.Split(preA, ".")
	ib := strings.Split(preB, ".")
	maxLen := len(ia)
	if len(ib) > maxLen {
		maxLen = len(ib)
	}
	for i := 0; i < maxLen; i++ {
		if i >= len(ia) {
			return -1
		}
		if i >= len(ib) {
			return 1
		}
		if ia[i] == ib[i] {
			continue
		}
		nx := numericSegmentRe.MatchString(ia[i])
		ny := numericSegmentRe.MatchString(ib[i])
		if nx && ny {
			return compareNumericSegments(ia[i], ib[i])
		}
		if nx != ny {
			if nx {
				return -1
			}
			return 1
		}
		if ia[i] < ib[i] {
			return -1
		}
		return 1
	}
	return 0
}

func compareNumericSegments(a, b string) int {
	var ba, bb big.Int
	_, okA := ba.SetString(a, 10)
	_, okB := bb.SetString(b, 10)
	if okA && okB {
		return ba.Cmp(&bb)
	}
	return strings.Compare(a, b)
}

// ParseEd25519PublicKeyPEM parses an SPKI PEM-encoded Ed25519 public key.
func ParseEd25519PublicKeyPEM(pemText string) (ed25519.PublicKey, error) {
	block, _ := pem.Decode([]byte(strings.TrimSpace(pemText)))
	if block == nil {
		return nil, &Error{Code: "invalid_public_key", Message: "failed to decode PEM block"}
	}
	pub, err := x509.ParsePKIXPublicKey(block.Bytes)
	if err != nil {
		return nil, &Error{Code: "invalid_public_key", Message: "invalid SPKI public key"}
	}
	edKey, ok := pub.(ed25519.PublicKey)
	if !ok || len(edKey) != ed25519.PublicKeySize {
		return nil, &Error{Code: "invalid_public_key", Message: "public key is not Ed25519"}
	}
	return edKey, nil
}

// PublicKeyFingerprint returns the SHA-256 hex digest of an Ed25519 public key.
func PublicKeyFingerprint(pub ed25519.PublicKey) string {
	sum := sha256.Sum256(pub)
	return hex.EncodeToString(sum[:])
}

// DecodeCanonicalEd25519Signature validates canonical base64 encoding and exact
// 64-byte length, matching decodeCanonicalEd25519Signature in update-manifest.ts.
func DecodeCanonicalEd25519Signature(signature string) ([]byte, error) {
	trimmed := strings.TrimSpace(signature)
	if !ed25519SigBase64Re.MatchString(trimmed) {
		return nil, &Error{Code: "invalid_signature", Message: "update signature does not match"}
	}
	padded := trimmed
	if !strings.HasSuffix(padded, "==") {
		padded += "=="
	}
	decoded, err := base64.StdEncoding.DecodeString(padded)
	if err != nil || len(decoded) != ed25519.SignatureSize {
		return nil, &Error{Code: "invalid_signature", Message: "update signature does not match"}
	}
	canonical := base64.StdEncoding.EncodeToString(decoded)
	if trimmed != canonical && trimmed != strings.TrimRight(canonical, "=") {
		return nil, &Error{Code: "invalid_signature", Message: "update signature does not match"}
	}
	return decoded, nil
}

// IsLoopbackHost reports whether hostname is a literal loopback address.
func IsLoopbackHost(hostname string) bool {
	h := strings.TrimSuffix(strings.Trim(strings.ToLower(strings.TrimSpace(hostname)), "[]"), ".")
	return h == "127.0.0.1" || h == "localhost" || h == "::1"
}

// IsRestrictedNetworkHost reports whether hostname is loopback, unspecified,
// link-local, cloud-metadata, or RFC1918/CGNAT private space.
func IsRestrictedNetworkHost(hostname string) bool {
	normalized := strings.TrimSuffix(strings.Trim(strings.ToLower(strings.TrimSpace(hostname)), "[]"), ".")
	if normalized == "" {
		return true
	}
	if normalized == "localhost" || strings.HasSuffix(normalized, ".localhost") || normalized == "fd00:ec2::254" {
		return true
	}
	addr, err := netip.ParseAddr(normalized)
	if err != nil {
		return false
	}
	return IsRestrictedAddr(addr)
}

// IsRestrictedAddr reports whether an IP address belongs to loopback, link-local,
// private, CGNAT, or unspecified address ranges.
func IsRestrictedAddr(addr netip.Addr) bool {
	addr = addr.Unmap()
	if addr.IsLoopback() || addr.IsUnspecified() || addr.IsLinkLocalUnicast() || addr.IsLinkLocalMulticast() || addr.IsPrivate() || addr.IsMulticast() {
		return true
	}
	if addr.Is4() {
		b := addr.As4()
		// 0.0.0.0/8 or 100.64.0.0/10 (CGNAT)
		if b[0] == 0 || (b[0] == 100 && b[1] >= 64 && b[1] <= 127) {
			return true
		}
	}
	return false
}

// IsAllowedFeedURL enforces HTTPS for all public URLs and permits plain HTTP
// only on loopback hosts when allowLoopback is true.
func IsAllowedFeedURL(u *url.URL, allowLoopback bool) bool {
	if u == nil || u.Host == "" || u.User != nil {
		return false
	}
	switch strings.ToLower(u.Scheme) {
	case "https":
		return true
	case "http":
		return allowLoopback && IsLoopbackHost(u.Hostname())
	default:
		return false
	}
}

// ValidateSafeExtractPath checks that extractTo stays strictly within installDir.
func ValidateSafeExtractPath(extractTo string) (string, error) {
	trimmed := strings.TrimSpace(extractTo)
	if trimmed == "" || trimmed == "." {
		return ".", nil
	}
	if strings.ContainsRune(trimmed, 0) || strings.Contains(trimmed, "\\") || strings.HasPrefix(trimmed, "/") {
		return "", fmt.Errorf("unsafe extractTo path %q", extractTo)
	}
	if len(trimmed) >= 2 && trimmed[1] == ':' {
		return "", fmt.Errorf("extractTo path must not contain drive letter: %q", extractTo)
	}
	parts := strings.Split(trimmed, "/")
	for _, seg := range parts {
		if seg == "" || seg == "." || seg == ".." {
			return "", fmt.Errorf("unsafe segment in extractTo path %q", extractTo)
		}
	}
	return path.Clean(trimmed), nil
}

// ResolveArtifactURL resolves an HTTPS URL or safe feed-relative path against feedBase.
func ResolveArtifactURL(feedBase, candidate string, allowLoopback bool) (string, error) {
	c := strings.TrimSpace(candidate)
	if c == "" {
		return "", &Error{Code: "invalid_url", Message: "artifact URL is empty"}
	}
	lower := strings.ToLower(c)
	if strings.HasPrefix(lower, "https://") || strings.HasPrefix(lower, "http://") {
		parsed, err := url.Parse(c)
		if err != nil || !IsAllowedFeedURL(parsed, allowLoopback) {
			return "", &Error{Code: "invalid_url", Message: fmt.Sprintf("disallowed artifact URL %q", candidate)}
		}
		return parsed.String(), nil
	}
	if strings.HasPrefix(c, "/") || strings.Contains(c, "..") || strings.Contains(c, "\\") || strings.Contains(c, ":") {
		return "", &Error{Code: "invalid_url", Message: fmt.Sprintf("artifact URL must be https or feed-relative: %q", candidate)}
	}
	if !relBundlePathRe.MatchString(c) && !relArtifactPathRe.MatchString(c) {
		return "", &Error{Code: "invalid_url", Message: fmt.Sprintf("unsafe relative artifact path %q", candidate)}
	}
	base, err := url.Parse(feedBase)
	if err != nil {
		return "", &Error{Code: "invalid_url", Message: fmt.Sprintf("invalid feed base %q", feedBase)}
	}
	ref, err := url.Parse(c)
	if err != nil {
		return "", &Error{Code: "invalid_url", Message: fmt.Sprintf("invalid relative artifact path %q", candidate)}
	}
	resolved := base.ResolveReference(ref)
	if !IsAllowedFeedURL(resolved, allowLoopback) {
		return "", &Error{Code: "invalid_url", Message: fmt.Sprintf("resolved artifact URL is not allowed: %q", resolved.String())}
	}
	return resolved.String(), nil
}

// PackageV2 represents one platform package in Schema 2 manifest.json.
type PackageV2 struct {
	File    string   `json:"file"`
	URL     string   `json:"url,omitempty"`
	Mirrors []string `json:"mirrors,omitempty"`
	SHA256  string   `json:"sha256"`
	Size    int64    `json:"size"`
}

// ManifestV2 is the Schema 2 Desktop release manifest with optional components[].
type ManifestV2 struct {
	Schema     int                  `json:"schema"`
	Version    string               `json:"version"`
	Packages   map[string]PackageV2 `json:"packages"`
	Components []ComponentSpec      `json:"components,omitempty"`
}

// ArtifactRef represents a Schema 3 bundle artifact.
type ArtifactRef struct {
	ArtifactID string   `json:"artifactId"`
	Format     string   `json:"format"`
	URL        string   `json:"url"`
	Mirrors    []string `json:"mirrors,omitempty"`
	SHA256     string   `json:"sha256"`
	Size       int64    `json:"size"`
	Signed     string   `json:"signed,omitempty"`
}

// NoarchBundleEntry represents a platform-independent Schema 3 bundle.
type NoarchBundleEntry struct {
	Arch             string      `json:"arch"`
	OriginAppVersion string      `json:"originAppVersion"`
	InputHash        string      `json:"inputHash"`
	Artifact         ArtifactRef `json:"artifact"`
}

// PlatformBundleEntry represents a per-target Schema 3 bundle.
type PlatformBundleEntry struct {
	Arch             string                 `json:"arch"`
	OriginAppVersion string                 `json:"originAppVersion"`
	InputHash        string                 `json:"inputHash"`
	Targets          map[string]ArtifactRef `json:"targets"`
}

// ShellPackageV3 describes a Desktop Shell package referenced in Schema 3.
type ShellPackageV3 struct {
	File    string   `json:"file"`
	URL     string   `json:"url"`
	Mirrors []string `json:"mirrors,omitempty"`
	SHA256  string   `json:"sha256"`
	Size    int64    `json:"size"`
}

// ShellSectionV3 describes the optional shell section in Schema 3 manifests.
type ShellSectionV3 struct {
	Version  string                    `json:"version"`
	Packages map[string]ShellPackageV3 `json:"packages"`
}

// BundlesV3 holds the three V2 App Bundles in Schema 3 manifests.
type BundlesV3 struct {
	Web            NoarchBundleEntry   `json:"web"`
	Backend        PlatformBundleEntry `json:"backend"`
	NodeNativeDeps PlatformBundleEntry `json:"node-native-deps"`
}

// CompatV3 holds Schema 3 compatibility metadata.
type CompatV3 struct {
	MinShellVersion       string `json:"minShellVersion"`
	MaxShellVersion       string `json:"maxShellVersion,omitempty"`
	MinNativeDepsHash     string `json:"minNativeDepsHash"`
	RunnerGatewayProtocol int    `json:"runnerGatewayProtocol"`
	DBSchemaEpoch         int    `json:"dbSchemaEpoch"`
	RollbackSafe          bool   `json:"rollbackSafe"`
}

// RolloutV3 holds Schema 3 rollout parameters.
type RolloutV3 struct {
	Percent int  `json:"percent"`
	Urgent  bool `json:"urgent,omitempty"`
}

// ComponentTarget defines platform-specific download details inside ComponentSpec.Targets.
type ComponentTarget struct {
	URL       string   `json:"url"`
	Mirrors   []string `json:"mirrors,omitempty"`
	SizeBytes int64    `json:"sizeBytes"`
	SHA256    string   `json:"sha256"`
	Format    string   `json:"format,omitempty"`
	ExtractTo string   `json:"extractTo,omitempty"`
}

// ComponentSpec defines a backward-compatible modular component entry in
// manifest.json or app-manifest.json (`components[]`), designed for Wave 2B
// on-demand packages (Simple Core vs Expert Mode optional extensions).
type ComponentSpec struct {
	ID              string                     `json:"id"`
	Label           string                     `json:"label"`
	Description     string                     `json:"description,omitempty"`
	Mode            InstallMode                `json:"mode"`
	Required        bool                       `json:"required"`
	DefaultSelected *bool                      `json:"defaultSelected,omitempty"`
	Target          string                     `json:"target,omitempty"`
	Format          string                     `json:"format,omitempty"`
	URL             string                     `json:"url,omitempty"`
	Mirrors         []string                   `json:"mirrors,omitempty"`
	SizeBytes       int64                      `json:"sizeBytes,omitempty"`
	SHA256          string                     `json:"sha256,omitempty"`
	ExtractTo       string                     `json:"extractTo,omitempty"`
	Platforms       []string                   `json:"platforms,omitempty"`
	Targets         map[string]ComponentTarget `json:"targets,omitempty"`
}

// AppManifestV3 is the Schema 3 V2 App Bundle manifest with optional components[].
type AppManifestV3 struct {
	Schema          int             `json:"schema"`
	Channel         string          `json:"channel"`
	ReleaseID       string          `json:"releaseId"`
	AppVersion      string          `json:"appVersion"`
	PublishedAt     string          `json:"publishedAt"`
	ReleaseNotesURL string          `json:"releaseNotesUrl,omitempty"`
	Rollout         RolloutV3       `json:"rollout"`
	Compat          CompatV3        `json:"compat"`
	Shell           *ShellSectionV3 `json:"shell,omitempty"`
	Bundles         BundlesV3       `json:"bundles"`
	Components      []ComponentSpec `json:"components,omitempty"`
}

// Verified holds a cryptographically verified Schema 2 or Schema 3 manifest.
type Verified struct {
	Schema               int
	Version              string
	Channel              string
	ReleaseID            string
	ManifestSHA256       string
	PublicKeyFingerprint string
	UsesBuiltInKey       bool
	V2                   *ManifestV2
	V3                   *AppManifestV3
}

// ResolvedComponent is a concrete, validated artifact ready to present in the
// transparent network plan and download for a specific target.
type ResolvedComponent struct {
	ID              string      `json:"id"`
	Label           string      `json:"label"`
	Description     string      `json:"description,omitempty"`
	Mode            InstallMode `json:"mode"`
	Required        bool        `json:"required"`
	DefaultSelected bool        `json:"defaultSelected"`
	Version         string      `json:"version"`
	Format          string      `json:"format"`
	URL             string      `json:"url"`
	Mirrors         []string    `json:"mirrors,omitempty"`
	SizeBytes       int64       `json:"sizeBytes"`
	SHA256          string      `json:"sha256"`
	ExtractTo       string      `json:"extractTo"`
	Target          string      `json:"target"`
}

// VerifyOptions controls Ed25519 manifest verification.
type VerifyOptions struct {
	PublicKeyPEM  string
	AllowLoopback bool
}

// VerifyAndParse verifies the Ed25519 signature over rawManifestBytes and parses
// either Schema 2 (manifest.json) or Schema 3 (app-manifest.json).
func VerifyAndParse(rawManifestBytes []byte, signature string, opts VerifyOptions) (*Verified, error) {
	if len(rawManifestBytes) == 0 || len(rawManifestBytes) > MaxManifestBytes {
		return nil, &Error{Code: "manifest_size", Message: "manifest payload is empty or exceeds maximum allowed size"}
	}
	if len(signature) > MaxSignatureBytes {
		return nil, &Error{Code: "signature_size", Message: "signature payload exceeds maximum allowed size"}
	}
	pubPEM := strings.TrimSpace(opts.PublicKeyPEM)
	usesBuiltIn := false
	if pubPEM == "" {
		pubPEM = DefaultPublicKeyPEM
		usesBuiltIn = true
	} else if pubPEM == strings.TrimSpace(DefaultPublicKeyPEM) {
		usesBuiltIn = true
	}
	pubKey, err := ParseEd25519PublicKeyPEM(pubPEM)
	if err != nil {
		return nil, err
	}
	sigBytes, err := DecodeCanonicalEd25519Signature(signature)
	if err != nil {
		return nil, err
	}
	if !ed25519.Verify(pubKey, rawManifestBytes, sigBytes) {
		return nil, &Error{Code: "invalid_signature", Message: "Ed25519 signature verification failed"}
	}

	var generic any
	if err := json.Unmarshal(rawManifestBytes, &generic); err != nil {
		return nil, &Error{Code: "invalid_json", Message: "update manifest is not valid JSON"}
	}
	if err := assertNoForbiddenKeys(generic); err != nil {
		return nil, err
	}
	rootObj, ok := generic.(map[string]any)
	if !ok {
		return nil, &Error{Code: "invalid_manifest", Message: "manifest root must be a JSON object"}
	}
	schemaNum, ok := rootObj["schema"].(float64)
	if !ok {
		return nil, &Error{Code: "invalid_manifest", Message: "manifest schema must be an integer"}
	}

	manifestDigest := sha256.Sum256(rawManifestBytes)
	verified := &Verified{
		ManifestSHA256:       hex.EncodeToString(manifestDigest[:]),
		PublicKeyFingerprint: PublicKeyFingerprint(pubKey),
		UsesBuiltInKey:       usesBuiltIn,
	}

	switch int(schemaNum) {
	case 2:
		var m ManifestV2
		if err := decodeStrictJSON(rawManifestBytes, &m); err != nil {
			return nil, &Error{Code: "invalid_manifest", Message: fmt.Sprintf("schema 2 parse error: %v", err)}
		}
		if err := validateManifestV2(&m, opts.AllowLoopback); err != nil {
			return nil, err
		}
		verified.Schema = 2
		verified.Version = m.Version
		verified.Channel = "stable"
		verified.V2 = &m
		return verified, nil
	case 3:
		var m AppManifestV3
		if err := decodeStrictJSON(rawManifestBytes, &m); err != nil {
			return nil, &Error{Code: "invalid_manifest", Message: fmt.Sprintf("schema 3 parse error: %v", err)}
		}
		if err := validateManifestV3(&m, opts.AllowLoopback); err != nil {
			return nil, err
		}
		verified.Schema = 3
		verified.Version = m.AppVersion
		verified.Channel = m.Channel
		verified.ReleaseID = m.ReleaseID
		verified.V3 = &m
		return verified, nil
	default:
		return nil, &Error{Code: "unsupported_schema", Message: fmt.Sprintf("unsupported manifest schema %v", schemaNum)}
	}
}

func decodeStrictJSON(data []byte, dst any) error {
	dec := json.NewDecoder(bytes.NewReader(data))
	if err := dec.Decode(dst); err != nil {
		return err
	}
	return nil
}

func assertNoForbiddenKeys(v any) error {
	switch node := v.(type) {
	case map[string]any:
		for k, child := range node {
			if _, forbidden := forbiddenKeys[k]; forbidden {
				return &Error{Code: "forbidden_key", Message: fmt.Sprintf("manifest contains forbidden key %q", k)}
			}
			if err := assertNoForbiddenKeys(child); err != nil {
				return err
			}
		}
	case []any:
		for _, child := range node {
			if err := assertNoForbiddenKeys(child); err != nil {
				return err
			}
		}
	}
	return nil
}

func validateManifestV2(m *ManifestV2, allowLoopback bool) error {
	if m.Schema != 2 {
		return &Error{Code: "invalid_manifest", Message: "expected schema 2"}
	}
	if !IsValidVersion(m.Version) {
		return &Error{Code: "invalid_version", Message: fmt.Sprintf("invalid version %q", m.Version)}
	}
	if len(m.Packages) == 0 && len(m.Components) == 0 {
		return &Error{Code: "invalid_manifest", Message: "schema 2 manifest has no packages or components"}
	}
	for target, pkg := range m.Packages {
		if target == "" || len(target) > 128 {
			return &Error{Code: "invalid_manifest", Message: fmt.Sprintf("invalid package key %q", target)}
		}
		if !safePackageFileRe.MatchString(pkg.File) || pkg.File == "." || pkg.File == ".." {
			return &Error{Code: "invalid_manifest", Message: fmt.Sprintf("unsafe package filename %q", pkg.File)}
		}
		if !sha256Re.MatchString(pkg.SHA256) {
			return &Error{Code: "invalid_manifest", Message: fmt.Sprintf("invalid sha256 for %q", target)}
		}
		if pkg.Size <= 0 {
			return &Error{Code: "invalid_manifest", Message: fmt.Sprintf("non-positive size for %q", target)}
		}
		if pkg.URL != "" {
			if err := validateArtifactOrHTTPSURL(pkg.URL, allowLoopback); err != nil {
				return err
			}
		}
		for _, mirror := range pkg.Mirrors {
			if err := validateArtifactOrHTTPSURL(mirror, allowLoopback); err != nil {
				return err
			}
		}
	}
	return validateComponents(m.Components, allowLoopback)
}

func validateManifestV3(m *AppManifestV3, allowLoopback bool) error {
	if m.Schema != 3 {
		return &Error{Code: "invalid_manifest", Message: "expected schema 3"}
	}
	switch m.Channel {
	case "stable", "beta", "canary":
	default:
		return &Error{Code: "invalid_manifest", Message: fmt.Sprintf("unsupported channel %q", m.Channel)}
	}
	if strings.TrimSpace(m.ReleaseID) == "" || len(m.ReleaseID) > 128 {
		return &Error{Code: "invalid_manifest", Message: "invalid releaseId"}
	}
	if !IsValidVersion(m.AppVersion) {
		return &Error{Code: "invalid_version", Message: fmt.Sprintf("invalid appVersion %q", m.AppVersion)}
	}
	if strings.TrimSpace(m.PublishedAt) == "" {
		return &Error{Code: "invalid_manifest", Message: "publishedAt is required"}
	}
	if m.Rollout.Percent < 0 || m.Rollout.Percent > 100 {
		return &Error{Code: "invalid_manifest", Message: "rollout.percent must be in 0..100"}
	}
	if !IsValidVersion(m.Compat.MinShellVersion) {
		return &Error{Code: "invalid_manifest", Message: "invalid compat.minShellVersion"}
	}
	if m.Compat.MaxShellVersion != "" && !IsValidVersion(m.Compat.MaxShellVersion) {
		return &Error{Code: "invalid_manifest", Message: "invalid compat.maxShellVersion"}
	}
	if !safeHashIDRe.MatchString(m.Compat.MinNativeDepsHash) || strings.Contains(m.Compat.MinNativeDepsHash, "..") {
		return &Error{Code: "invalid_manifest", Message: "invalid compat.minNativeDepsHash"}
	}
	if m.Compat.RunnerGatewayProtocol <= 0 || m.Compat.DBSchemaEpoch < 0 {
		return &Error{Code: "invalid_manifest", Message: "invalid compat protocol or dbSchemaEpoch"}
	}
	if m.Shell != nil {
		if !IsValidVersion(m.Shell.Version) {
			return &Error{Code: "invalid_manifest", Message: "invalid shell.version"}
		}
		for k, pkg := range m.Shell.Packages {
			if !safePackageFileRe.MatchString(pkg.File) || pkg.File == "." || pkg.File == ".." {
				return &Error{Code: "invalid_manifest", Message: fmt.Sprintf("unsafe shell file for %q", k)}
			}
			if err := validateArtifactOrHTTPSURL(pkg.URL, allowLoopback); err != nil {
				return err
			}
			for _, mu := range pkg.Mirrors {
				if err := validateArtifactOrHTTPSURL(mu, allowLoopback); err != nil {
					return err
				}
			}
			if !sha256Re.MatchString(pkg.SHA256) || pkg.Size <= 0 {
				return &Error{Code: "invalid_manifest", Message: fmt.Sprintf("invalid shell checksum or size for %q", k)}
			}
		}
	}
	if m.Bundles.Web.Arch != "noarch" {
		return &Error{Code: "invalid_manifest", Message: "bundles.web.arch must be noarch"}
	}
	if err := validateArtifactRef(m.Bundles.Web.Artifact, allowLoopback); err != nil {
		return err
	}
	if m.Bundles.Backend.Arch != "per-target" {
		return &Error{Code: "invalid_manifest", Message: "bundles.backend.arch must be per-target"}
	}
	for _, ref := range m.Bundles.Backend.Targets {
		if err := validateArtifactRef(ref, allowLoopback); err != nil {
			return err
		}
	}
	if m.Bundles.NodeNativeDeps.Arch != "per-target" {
		return &Error{Code: "invalid_manifest", Message: "bundles.node-native-deps.arch must be per-target"}
	}
	for _, ref := range m.Bundles.NodeNativeDeps.Targets {
		if err := validateArtifactRef(ref, allowLoopback); err != nil {
			return err
		}
	}
	return validateComponents(m.Components, allowLoopback)
}

func validateArtifactRef(ref ArtifactRef, allowLoopback bool) error {
	if !safeArtifactIDRe.MatchString(ref.ArtifactID) {
		return &Error{Code: "invalid_manifest", Message: fmt.Sprintf("invalid artifactId %q", ref.ArtifactID)}
	}
	switch ref.Format {
	case "tar.zst", "tar.gz", "zip", "exe":
	default:
		return &Error{Code: "invalid_manifest", Message: fmt.Sprintf("unsupported artifact format %q", ref.Format)}
	}
	if err := validateArtifactOrHTTPSURL(ref.URL, allowLoopback); err != nil {
		return err
	}
	for _, mu := range ref.Mirrors {
		if err := validateArtifactOrHTTPSURL(mu, allowLoopback); err != nil {
			return err
		}
	}
	if !sha256Re.MatchString(ref.SHA256) || ref.Size <= 0 {
		return &Error{Code: "invalid_manifest", Message: fmt.Sprintf("invalid checksum or size for artifact %q", ref.ArtifactID)}
	}
	return nil
}

func validateComponents(components []ComponentSpec, allowLoopback bool) error {
	seen := make(map[string]struct{}, len(components))
	for _, comp := range components {
		if !safeComponentIDRe.MatchString(comp.ID) {
			return &Error{Code: "invalid_component", Message: fmt.Sprintf("invalid component id %q", comp.ID)}
		}
		key := comp.ID + "@" + comp.Target
		if _, dup := seen[key]; dup {
			return &Error{Code: "invalid_component", Message: fmt.Sprintf("duplicate component %q", key)}
		}
		seen[key] = struct{}{}
		if strings.TrimSpace(comp.Label) == "" {
			return &Error{Code: "invalid_component", Message: fmt.Sprintf("component %q requires label", comp.ID)}
		}
		if comp.Mode != "" && comp.Mode != ModeSimple && comp.Mode != ModeExpert {
			return &Error{Code: "invalid_component", Message: fmt.Sprintf("component %q has invalid mode %q", comp.ID, comp.Mode)}
		}
		if comp.ExtractTo != "" {
			if _, err := ValidateSafeExtractPath(comp.ExtractTo); err != nil {
				return &Error{Code: "invalid_component", Message: err.Error()}
			}
		}
		if len(comp.Targets) > 0 {
			for tgt, spec := range comp.Targets {
				if tgt == "" || len(tgt) > 64 {
					return &Error{Code: "invalid_component", Message: fmt.Sprintf("component %q has invalid target key %q", comp.ID, tgt)}
				}
				if err := validateComponentPayload(comp.ID, spec.URL, spec.Mirrors, spec.SizeBytes, spec.SHA256, spec.ExtractTo, allowLoopback); err != nil {
					return err
				}
			}
			continue
		}
		if err := validateComponentPayload(comp.ID, comp.URL, comp.Mirrors, comp.SizeBytes, comp.SHA256, comp.ExtractTo, allowLoopback); err != nil {
			return err
		}
	}
	return nil
}

func validateComponentPayload(id, rawURL string, mirrors []string, sizeBytes int64, sha, extractTo string, allowLoopback bool) error {
	if err := validateArtifactOrHTTPSURL(rawURL, allowLoopback); err != nil {
		return err
	}
	for _, mu := range mirrors {
		if err := validateArtifactOrHTTPSURL(mu, allowLoopback); err != nil {
			return err
		}
	}
	if sizeBytes <= 0 {
		return &Error{Code: "invalid_component", Message: fmt.Sprintf("component %q must declare positive sizeBytes", id)}
	}
	if !sha256Re.MatchString(sha) {
		return &Error{Code: "invalid_component", Message: fmt.Sprintf("component %q has invalid sha256", id)}
	}
	if extractTo != "" {
		if _, err := ValidateSafeExtractPath(extractTo); err != nil {
			return &Error{Code: "invalid_component", Message: err.Error()}
		}
	}
	return nil
}

func validateArtifactOrHTTPSURL(raw string, allowLoopback bool) error {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return &Error{Code: "invalid_url", Message: "empty artifact URL"}
	}
	lower := strings.ToLower(trimmed)
	if strings.HasPrefix(lower, "https://") || strings.HasPrefix(lower, "http://") {
		u, err := url.Parse(trimmed)
		if err != nil || !IsAllowedFeedURL(u, allowLoopback) {
			return &Error{Code: "invalid_url", Message: fmt.Sprintf("disallowed URL %q", raw)}
		}
		return nil
	}
	if strings.HasPrefix(trimmed, "/") || strings.Contains(trimmed, "..") || strings.Contains(trimmed, "\\") || strings.Contains(trimmed, ":") {
		return &Error{Code: "invalid_url", Message: fmt.Sprintf("disallowed relative path %q", raw)}
	}
	if !relBundlePathRe.MatchString(trimmed) && !relArtifactPathRe.MatchString(trimmed) {
		return &Error{Code: "invalid_url", Message: fmt.Sprintf("unsafe relative artifact path %q", raw)}
	}
	return nil
}

// AvailableComponents returns every component offered by the verified manifest
// for the given target (e.g. "darwin-arm64", "win32-x64", "linux-x64").
//
// When the manifest provides an explicit `components[]` catalog (Wave 2B+),
// those components are returned directly. When `components[]` is absent (legacy
// Schema 2 or legacy Schema 3 manifests), a backward-compatible core plan is
// synthesized automatically so existing releases install seamlessly.
func (v *Verified) AvailableComponents(target, feedBase string, allowLoopback bool) ([]ResolvedComponent, error) {
	if v == nil {
		return nil, errors.New("verified manifest is nil")
	}
	if v.V2 != nil && len(v.V2.Components) > 0 {
		explicit, err := resolveExplicitComponents(v.V2.Components, target, v.Version, feedBase, allowLoopback, len(v.V2.Packages) > 0)
		if err != nil {
			return nil, err
		}
		if !hasCoreComponent(explicit) && len(v.V2.Packages) > 0 {
			core, coreErr := synthesizeFromV2(v.V2, target, feedBase, allowLoopback)
			if coreErr != nil {
				return nil, coreErr
			}
			return append(core, explicit...), nil
		}
		if len(explicit) == 0 {
			return nil, &Error{Code: "unsupported_target", Message: fmt.Sprintf("manifest has no components for target %q", target)}
		}
		return explicit, nil
	}
	if v.V3 != nil && len(v.V3.Components) > 0 {
		return resolveExplicitComponents(v.V3.Components, target, v.Version, feedBase, allowLoopback, false)
	}
	if v.V2 != nil {
		return synthesizeFromV2(v.V2, target, feedBase, allowLoopback)
	}
	if v.V3 != nil {
		return synthesizeFromV3(v.V3, target, feedBase, allowLoopback)
	}
	return nil, &Error{Code: "invalid_manifest", Message: "manifest has no resolvable packages"}
}

func hasCoreComponent(components []ResolvedComponent) bool {
	for _, c := range components {
		if c.Required || c.Mode == ModeSimple {
			return true
		}
	}
	return false
}

func targetCandidateKeys(target string) []string {
	if strings.HasPrefix(target, "win32-") {
		return []string{target + "-zst", target + "-archive", target}
	}
	return []string{target + "-zst", target}
}

func resolveExplicitComponents(specs []ComponentSpec, target, version, feedBase string, allowLoopback, allowEmpty bool) ([]ResolvedComponent, error) {
	var out []ResolvedComponent
	for _, spec := range specs {
		if spec.Target != "" && spec.Target != "noarch" && spec.Target != target {
			continue
		}
		rawURL := spec.URL
		rawMirrors := spec.Mirrors
		sizeBytes := spec.SizeBytes
		sha := spec.SHA256
		format := spec.Format
		extractTo := spec.ExtractTo
		resolvedTarget := target

		if len(spec.Targets) > 0 {
			ts, ok := lookupComponentTarget(spec.Targets, target)
			if !ok {
				continue
			}
			rawURL = ts.URL
			rawMirrors = ts.Mirrors
			sizeBytes = ts.SizeBytes
			sha = ts.SHA256
			if ts.Format != "" {
				format = ts.Format
			}
			if ts.ExtractTo != "" {
				extractTo = ts.ExtractTo
			}
		} else if spec.Target == "noarch" {
			resolvedTarget = "noarch"
		}

		resolvedURL, err := ResolveArtifactURL(feedBase, rawURL, allowLoopback)
		if err != nil {
			return nil, err
		}
		mirrors := make([]string, 0, len(rawMirrors))
		for _, m := range rawMirrors {
			rm, err := ResolveArtifactURL(feedBase, m, allowLoopback)
			if err != nil {
				return nil, err
			}
			mirrors = append(mirrors, rm)
		}
		safeExtract, err := ValidateSafeExtractPath(extractTo)
		if err != nil {
			return nil, err
		}
		if format == "" {
			format = InferFormat(resolvedURL)
		}
		mode := spec.Mode
		if mode == "" {
			if spec.Required {
				mode = ModeSimple
			} else {
				mode = ModeExpert
			}
		}
		defSel := spec.Required || mode == ModeSimple
		if spec.DefaultSelected != nil {
			defSel = *spec.DefaultSelected
		}
		if spec.Required {
			defSel = true
		}
		out = append(out, ResolvedComponent{
			ID:              spec.ID,
			Label:           spec.Label,
			Description:     spec.Description,
			Mode:            mode,
			Required:        spec.Required,
			DefaultSelected: defSel,
			Version:         version,
			Format:          format,
			URL:             resolvedURL,
			Mirrors:         mirrors,
			SizeBytes:       sizeBytes,
			SHA256:          sha,
			ExtractTo:       safeExtract,
			Target:          resolvedTarget,
		})
	}
	if len(out) == 0 && !allowEmpty {
		return nil, &Error{Code: "unsupported_target", Message: fmt.Sprintf("manifest has no components for target %q", target)}
	}
	return out, nil
}

func lookupComponentTarget(targets map[string]ComponentTarget, target string) (ComponentTarget, bool) {
	for _, key := range targetCandidateKeys(target) {
		if ts, ok := targets[key]; ok {
			return ts, true
		}
	}
	if ts, ok := targets["noarch"]; ok {
		return ts, true
	}
	return ComponentTarget{}, false
}

func selectV2Package(packages map[string]PackageV2, target string) (PackageV2, bool) {
	for _, key := range targetCandidateKeys(target) {
		if pkg, ok := packages[key]; ok {
			return pkg, true
		}
	}
	return PackageV2{}, false
}

func selectV3ShellPackage(packages map[string]ShellPackageV3, target string) (ShellPackageV3, bool) {
	for _, key := range targetCandidateKeys(target) {
		if sp, ok := packages[key]; ok {
			return sp, true
		}
	}
	return ShellPackageV3{}, false
}

func synthesizeFromV2(m *ManifestV2, target, feedBase string, allowLoopback bool) ([]ResolvedComponent, error) {
	// Prefer Wave 2A solid *-zst archives when published, then Windows portable
	// archive for atomic extraction, falling back to legacy <target> keys.
	pkg, ok := selectV2Package(m.Packages, target)
	if !ok {
		return nil, &Error{Code: "unsupported_target", Message: fmt.Sprintf("manifest has no package for target %q", target)}
	}
	rawURL := pkg.URL
	if rawURL == "" {
		rawURL = fmt.Sprintf("download/%s%s/%s", ReleaseTagPrefix, m.Version, pkg.File)
	}
	resolvedURL, err := ResolveArtifactURL(feedBase, rawURL, allowLoopback)
	if err != nil {
		return nil, err
	}
	mirrors := make([]string, 0, len(pkg.Mirrors))
	for _, mu := range pkg.Mirrors {
		rm, err := ResolveArtifactURL(feedBase, mu, allowLoopback)
		if err != nil {
			return nil, err
		}
		mirrors = append(mirrors, rm)
	}
	return []ResolvedComponent{
		{
			ID:              "core",
			Label:           "LingerX Core (Simple Mode)",
			Description:     "Complete LingerX desktop application package.",
			Mode:            ModeSimple,
			Required:        true,
			DefaultSelected: true,
			Version:         m.Version,
			Format:          InferFormat(pkg.File),
			URL:             resolvedURL,
			Mirrors:         mirrors,
			SizeBytes:       pkg.Size,
			SHA256:          pkg.SHA256,
			ExtractTo:       ".",
			Target:          target,
		},
	}, nil
}

func synthesizeFromV3(m *AppManifestV3, target, feedBase string, allowLoopback bool) ([]ResolvedComponent, error) {
	var out []ResolvedComponent
	if m.Shell != nil {
		if sp, ok := selectV3ShellPackage(m.Shell.Packages, target); ok {
			resolvedURL, err := ResolveArtifactURL(feedBase, sp.URL, allowLoopback)
			if err != nil {
				return nil, err
			}
			mirrors := make([]string, 0, len(sp.Mirrors))
			for _, mu := range sp.Mirrors {
				rm, err := ResolveArtifactURL(feedBase, mu, allowLoopback)
				if err != nil {
					return nil, err
				}
				mirrors = append(mirrors, rm)
			}
			out = append(out, ResolvedComponent{
				ID:              "core-shell",
				Label:           "LingerX Desktop Shell (Simple Mode)",
				Description:     "Signed desktop shell baseline for " + target + ".",
				Mode:            ModeSimple,
				Required:        true,
				DefaultSelected: true,
				Version:         m.Shell.Version,
				Format:          InferFormat(sp.File),
				URL:             resolvedURL,
				Mirrors:         mirrors,
				SizeBytes:       sp.Size,
				SHA256:          sp.SHA256,
				ExtractTo:       ".",
				Target:          target,
			})
		}
	}

	// Include Schema 3 app bundles seamlessly for full backward compatibility.
	appendBundle := func(id, label, desc, extractTo, tgt string, ref ArtifactRef) error {
		resolvedURL, err := ResolveArtifactURL(feedBase, ref.URL, allowLoopback)
		if err != nil {
			return err
		}
		mirrors := make([]string, 0, len(ref.Mirrors))
		for _, mu := range ref.Mirrors {
			rm, err := ResolveArtifactURL(feedBase, mu, allowLoopback)
			if err != nil {
				return err
			}
			mirrors = append(mirrors, rm)
		}
		out = append(out, ResolvedComponent{
			ID:              id,
			Label:           label,
			Description:     desc,
			Mode:            ModeSimple,
			Required:        true,
			DefaultSelected: true,
			Version:         m.AppVersion,
			Format:          ref.Format,
			URL:             resolvedURL,
			Mirrors:         mirrors,
			SizeBytes:       ref.Size,
			SHA256:          ref.SHA256,
			ExtractTo:       extractTo,
			Target:          tgt,
		})
		return nil
	}

	if err := appendBundle("bundle-web", "LingerX Web UI Bundle", "Platform-independent web application assets.", "bundles/web", "noarch", m.Bundles.Web.Artifact); err != nil {
		return nil, err
	}
	if backendRef, ok := m.Bundles.Backend.Targets[target]; ok {
		if err := appendBundle("bundle-backend", "LingerX Core Backend Bundle", "Local TeamHub, Node Services, and daemon runtime.", "bundles/backend", target, backendRef); err != nil {
			return nil, err
		}
	} else {
		return nil, &Error{Code: "unsupported_target", Message: fmt.Sprintf("schema 3 manifest missing backend bundle for %q", target)}
	}
	if depsRef, ok := m.Bundles.NodeNativeDeps.Targets[target]; ok {
		if err := appendBundle("bundle-node-native-deps", "LingerX Native Dependencies Bundle", "Target-specific native Node modules.", "bundles/node-native-deps", target, depsRef); err != nil {
			return nil, err
		}
	} else {
		return nil, &Error{Code: "unsupported_target", Message: fmt.Sprintf("schema 3 manifest missing node-native-deps bundle for %q", target)}
	}
	return out, nil
}

// SelectComponents filters available components according to install mode and
// optional explicit --components overrides. Required components are always kept.
func SelectComponents(available []ResolvedComponent, mode InstallMode, requestedIDs []string) ([]ResolvedComponent, error) {
	byID := make(map[string]ResolvedComponent, len(available))
	for _, c := range available {
		byID[c.ID] = c
	}
	explicit := make(map[string]bool, len(requestedIDs))
	for _, raw := range requestedIDs {
		id := strings.TrimSpace(raw)
		if id == "" {
			continue
		}
		if _, exists := byID[id]; !exists {
			known := make([]string, 0, len(available))
			for _, c := range available {
				known = append(known, c.ID)
			}
			sort.Strings(known)
			return nil, fmt.Errorf("unknown component %q (available: %s)", id, strings.Join(known, ", "))
		}
		explicit[id] = true
	}

	var selected []ResolvedComponent
	for _, c := range available {
		if c.Required {
			selected = append(selected, c)
			continue
		}
		if len(explicit) > 0 {
			if explicit[c.ID] {
				selected = append(selected, c)
			}
			continue
		}
		switch mode {
		case ModeSimple:
			if c.Mode == ModeSimple && c.DefaultSelected {
				selected = append(selected, c)
			}
		case ModeExpert:
			if c.Mode == ModeSimple || c.Mode == ModeExpert {
				if c.DefaultSelected || c.Mode == ModeExpert {
					selected = append(selected, c)
				}
			}
		}
	}
	if len(selected) == 0 {
		return nil, errors.New("no components selected for installation")
	}
	return selected, nil
}

// InferFormat infers archive/binary format from a filename or URL path.
func InferFormat(raw string) string {
	lower := strings.ToLower(raw)
	if idx := strings.IndexAny(lower, "?#"); idx >= 0 {
		lower = lower[:idx]
	}
	switch {
	case strings.HasSuffix(lower, ".tar.zst"), strings.HasSuffix(lower, ".tzst"):
		return "tar.zst"
	case strings.HasSuffix(lower, ".tar.gz"), strings.HasSuffix(lower, ".tgz"):
		return "tar.gz"
	case strings.HasSuffix(lower, ".zip"):
		return "zip"
	case strings.HasSuffix(lower, ".exe"):
		return "exe"
	default:
		return "tar.gz"
	}
}

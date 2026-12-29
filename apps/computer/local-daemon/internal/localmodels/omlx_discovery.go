package localmodels

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net"
	"net/http"
	"net/http/httptrace"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"time"
	"unicode"
	"unicode/utf8"
)

const (
	// OMLXBaseURLEnvKey explicitly attaches LingerX to a loopback oMLX server.
	OMLXBaseURLEnvKey = "LINGER_OMLX_BASE_URL"
	// OMLXLegacyBaseURLEnvKey is the shared fallback loopback URL override.
	OMLXLegacyBaseURLEnvKey = "OMLX_BASE_URL"
	// OMLXAPIKeyEnvKey supplies an optional bearer token for loopback oMLX requests.
	OMLXAPIKeyEnvKey = "LINGER_OMLX_API_KEY" //nolint:gosec // G101: environment variable name, not a credential
	// OMLXAPIKeyFileEnvKey supplies an optional 0600 file containing the oMLX bearer token.
	OMLXAPIKeyFileEnvKey = "LINGER_OMLX_API_KEY_FILE" //nolint:gosec // G101: environment variable name, not a credential
	// OMLXBinEnvKey overrides the oMLX CLI binary path for managed headless launches.
	OMLXBinEnvKey = "LINGER_OMLX_BIN"
	// OMLXAutoStartEnvKey controls managed headless launch ("true"/"1" forces start even with an empty model dir; "false"/"0" disables).
	OMLXAutoStartEnvKey = "LINGER_OMLX_AUTO_START"
	// OMLXMaxContextTokensEnvKey overrides the 24 GiB unified-memory context-window safety clamp.
	OMLXMaxContextTokensEnvKey = "LINGER_OMLX_MAX_CONTEXT_TOKENS" //nolint:gosec // G101: environment variable name, not a credential

	omlxRuntimeDescriptorFilename      = "omlx-runtime.json"
	omlxManagedAPIKeyFilename          = "omlx-api-key" //nolint:gosec // G101: filename constant, not a credential
	omlxAppBundleCLIPath               = "/Applications/oMLX.app/Contents/MacOS/omlx-cli"
	defaultOMLXAttachProbeTimeout      = 300 * time.Millisecond
	defaultOMLXAttachProbeRetryBackoff = 50 * time.Millisecond
	defaultOMLXAttachProbeRetryTimeout = 550 * time.Millisecond
	defaultOMLXAttachProbeTotalBudget  = defaultOMLXAttachProbeTimeout + defaultOMLXAttachProbeRetryBackoff + defaultOMLXAttachProbeRetryTimeout
	minOMLXAttachProbeRetryBackoff     = 2 * time.Millisecond
	maxOMLXAttachProbeBodyBytes        = 4096
	maxOMLXUserSettingsBytes           = 256 << 10

	windowsErrorNetnameDeleted    syscall.Errno = 64
	windowsErrorConnectionRefused syscall.Errno = 1225
	windowsWSAECONNABORTED        syscall.Errno = 10053
	windowsWSAECONNRESET          syscall.Errno = 10054
	windowsWSAETIMEDOUT           syscall.Errno = 10060
)

// ErrOMLXAttachEndpointUnavailable reports that a loopback oMLX endpoint
// configured in user settings did not confirm absence via connection refusal
// and could not be safely attached, preventing a duplicate managed oMLX launch.
var ErrOMLXAttachEndpointUnavailable = errors.New("omlx attach endpoint unavailable")

// OMLXProbeStatus classifies the outcome of a loopback oMLX /health probe.
type OMLXProbeStatus string

const (
	// OMLXProbeHealthy indicates a valid non-HTML HTTP 200 response from /health.
	OMLXProbeHealthy OMLXProbeStatus = "healthy"
	// OMLXProbeConnRefused indicates confirmed TCP connection refusal (no listener).
	OMLXProbeConnRefused OMLXProbeStatus = "connection_refused"
	// OMLXProbeCanceled indicates the caller's context was canceled or expired.
	OMLXProbeCanceled OMLXProbeStatus = "canceled"
	// OMLXProbeTimeout indicates the probe timed out waiting for /health.
	OMLXProbeTimeout OMLXProbeStatus = "timeout"
	// OMLXProbeConnReset indicates the connection reset or closed prematurely.
	OMLXProbeConnReset OMLXProbeStatus = "connection_reset"
	// OMLXProbeBusyStatus indicates a transient HTTP 429 or 5xx response.
	OMLXProbeBusyStatus OMLXProbeStatus = "busy_http_status"
	// OMLXProbeAuthRejected indicates an HTTP 401 or 403 response on /health.
	OMLXProbeAuthRejected OMLXProbeStatus = "auth_rejected"
	// OMLXProbeUnexpectedHTML indicates an HTTP 200 response serving HTML rather than oMLX.
	OMLXProbeUnexpectedHTML OMLXProbeStatus = "unexpected_html"
	// OMLXProbeUnexpectedResponse indicates a non-refused unexpected HTTP status or transport failure.
	OMLXProbeUnexpectedResponse OMLXProbeStatus = "unexpected_response"
	// OMLXProbeInvalidEndpoint indicates a non-loopback or malformed probe URL.
	OMLXProbeInvalidEndpoint OMLXProbeStatus = "invalid_endpoint"
)

// OMLXAttachProbeError describes why an existing loopback endpoint configured
// in ~/.omlx/settings.json blocked both read-only attach and fallback managed
// oMLX launch.
type OMLXAttachProbeError struct {
	BaseURL    string
	Status     OMLXProbeStatus
	HTTPStatus int
	Attempts   int
	Cause      error
}

// Error formats a credential-free diagnostic summary of the failed attach probe.
func (e *OMLXAttachProbeError) Error() string {
	if e == nil {
		return ErrOMLXAttachEndpointUnavailable.Error()
	}
	if e.HTTPStatus > 0 {
		return fmt.Sprintf(
			"%s at %s: status=%s http_status=%d attempts=%d",
			ErrOMLXAttachEndpointUnavailable.Error(),
			e.BaseURL,
			e.Status,
			e.HTTPStatus,
			e.Attempts,
		)
	}
	if e.Cause != nil {
		return fmt.Sprintf(
			"%s at %s: status=%s attempts=%d: %v",
			ErrOMLXAttachEndpointUnavailable.Error(),
			e.BaseURL,
			e.Status,
			e.Attempts,
			e.Cause,
		)
	}
	return fmt.Sprintf(
		"%s at %s: status=%s attempts=%d",
		ErrOMLXAttachEndpointUnavailable.Error(),
		e.BaseURL,
		e.Status,
		e.Attempts,
	)
}

// Is matches ErrOMLXAttachEndpointUnavailable for errors.Is checks.
func (e *OMLXAttachProbeError) Is(target error) bool {
	return target == ErrOMLXAttachEndpointUnavailable
}

// Unwrap returns the underlying non-context transport error, if any, without
// exposing per-attempt probe context deadlines as caller context expiration.
func (e *OMLXAttachProbeError) Unwrap() error {
	if e == nil || e.Cause == nil {
		return nil
	}
	if errors.Is(e.Cause, context.DeadlineExceeded) || errors.Is(e.Cause, context.Canceled) {
		return nil
	}
	return e.Cause
}

// OMLXDiscoveryMode describes how DiscoverOrCreateOMLXBackend resolved an oMLX endpoint.
type OMLXDiscoveryMode string

const (
	OMLXDiscoveryNone     OMLXDiscoveryMode = ""
	OMLXDiscoveryExplicit OMLXDiscoveryMode = "explicit"
	OMLXDiscoveryAttached OMLXDiscoveryMode = "attached"
	OMLXDiscoveryManaged  OMLXDiscoveryMode = "managed"
)

// OMLXDiscoveryOptions configures three-tier loopback oMLX discovery:
//  1. Explicit LINGER_OMLX_BASE_URL / OMLX_BASE_URL override (loopback-only).
//  2. Read-only attach to an already-running user oMLX server read from
//     ~/.omlx/settings.json (default 900ms total /health budget: 300ms initial
//     attempt, up to 50ms backoff, and up to 550ms retry on transient timeout,
//     reset, HTTP 429, or 5xx, or partitioned within ProbeTimeout and any
//     earlier caller deadline while omitting sub-threshold sleeps; fails closed
//     without managed fallback unless dial connection refusal confirms absence;
//     never killed on Close).
//  3. Optional managed isolated `serve --headless` subprocess using a dedicated
//     --base-path, ephemeral --api-key (CD-01), and --no-hf-cache.
type omlxLocalhostFamilyDetector func() (hasIPv4, hasIPv6 bool)

type omlxLoopbackDialFunc func(ctx context.Context, timeout time.Duration, network, addr string) (net.Conn, error)

type OMLXDiscoveryOptions struct {
	Environment             map[string]string
	StateDirectory          string
	ModelDir                string
	HomeDir                 string
	AppBundleCLIPath        string
	ExtraBinDirs            []string
	TotalMemoryBytes        uint64
	ProbeTimeout            time.Duration
	HTTPClient              *http.Client
	SkipStartManaged        bool
	Now                     func() time.Time
	detectLocalhostFamilies omlxLocalhostFamilyDetector
	dialLoopback            omlxLoopbackDialFunc
}

// OMLXDiscoveryResult holds the discovered or managed OMLXBackend (if any).
// API keys are intentionally omitted from this struct.
type OMLXDiscoveryResult struct {
	Backend *OMLXBackend
	Mode    OMLXDiscoveryMode
	BaseURL string
	Binary  string
}

type omlxUserSettingsDoc struct {
	Server struct {
		Host string `json:"host"`
		Port int    `json:"port"`
	} `json:"server"`
	Auth struct {
		APIKey string `json:"api_key"`
	} `json:"auth"`
}

// DiscoverOrCreateOMLXBackend discovers an explicit or already-running loopback
// oMLX server, or creates (and optionally starts) an isolated managed headless
// instance without modifying ~/.omlx/settings.json or colliding on memory/ports.
func DiscoverOrCreateOMLXBackend(ctx context.Context, opts OMLXDiscoveryOptions) (OMLXDiscoveryResult, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := omlxParentContextErr(ctx, time.Now()); err != nil {
		return OMLXDiscoveryResult{}, err
	}
	env := opts.Environment
	maxCtxTokens := parseOMLXPositiveUint64(omlxEnvValue(env, OMLXMaxContextTokensEnvKey))
	stateDir := strings.TrimSpace(opts.StateDirectory)
	runtimeDescriptorPath := ""
	if stateDir != "" {
		runtimeDescriptorPath = filepath.Join(filepath.Clean(stateDir), omlxRuntimeDescriptorFilename)
	}
	explicitKey := strings.TrimSpace(omlxEnvValue(env, OMLXAPIKeyEnvKey))
	explicitKeyFile := strings.TrimSpace(omlxEnvValue(env, OMLXAPIKeyFileEnvKey))

	// Tier 1: Explicit loopback URL override.
	rawURL := strings.TrimSpace(omlxEnvValue(env, OMLXBaseURLEnvKey))
	if rawURL == "" {
		rawURL = strings.TrimSpace(omlxEnvValue(env, OMLXLegacyBaseURLEnvKey))
	}
	if rawURL != "" {
		if validatedLoopbackURL(rawURL) == "" {
			return OMLXDiscoveryResult{}, errors.New("explicit oMLX base URL must be a direct loopback HTTP URL with an explicit port")
		}
		backend, err := NewOMLXBackend(OMLXConfig{
			BaseURL:               rawURL,
			APIKey:                explicitKey,
			APIKeyFile:            explicitKeyFile,
			TotalMemoryBytes:      opts.TotalMemoryBytes,
			MaxContextTokens:      maxCtxTokens,
			RuntimeDescriptorPath: runtimeDescriptorPath,
			HTTPClient:            ensureOMLXDiscoveryLoopbackHTTPClientWithHooks(opts.HTTPClient, opts.detectLocalhostFamilies, opts.dialLoopback),
			Now:                   opts.Now,
		})
		if err != nil {
			return OMLXDiscoveryResult{}, err
		}
		return OMLXDiscoveryResult{
			Backend: backend,
			Mode:    OMLXDiscoveryExplicit,
			BaseURL: backend.BaseURL(),
		}, nil
	}

	homeDir := strings.TrimSpace(opts.HomeDir)
	if homeDir == "" {
		homeDir = strings.TrimSpace(omlxEnvValue(env, "HOME"))
	}
	if homeDir == "" {
		if resolved, err := os.UserHomeDir(); err == nil {
			homeDir = strings.TrimSpace(resolved)
		}
	}

	if err := omlxParentContextErr(ctx, time.Now()); err != nil {
		return OMLXDiscoveryResult{}, err
	}

	// Tier 2: Read-only attach to an already-running user oMLX instance via
	// ~/.omlx/settings.json so 24 GB Macs never spawn a duplicate second engine.
	if settings, ok := readUserOMLXSettings(homeDir); ok {
		host := strings.TrimSpace(settings.Server.Host)
		if host == "" {
			host = OMLXDefaultHost
		}
		if isLoopbackHost(host) {
			port := settings.Server.Port
			if port <= 0 {
				port = OMLXDefaultPort
			}
			if port <= 65535 {
				probeHost := OMLXDefaultHost
				trimmedHost := strings.TrimPrefix(strings.TrimSuffix(host, "]"), "[")
				if strings.EqualFold(host, "localhost") {
					probeHost = "localhost"
				} else if ip := net.ParseIP(trimmedHost); ip != nil && ip.IsLoopback() {
					if ip4 := ip.To4(); ip4 != nil {
						probeHost = ip4.String()
					} else {
						probeHost = "[" + ip.String() + "]"
					}
				}
				candidateURL := fmt.Sprintf("http://%s:%d", probeHost, port)
				outcome, attempts := probeOMLXAttachLoopbackWithHooks(ctx, candidateURL, opts.ProbeTimeout, opts.HTTPClient, opts.detectLocalhostFamilies, opts.dialLoopback)
				switch outcome.status {
				case OMLXProbeHealthy:
					if err := omlxParentContextErr(ctx, time.Now()); err != nil {
						return OMLXDiscoveryResult{}, err
					}
					apiKey := explicitKey
					apiKeyFile := explicitKeyFile
					if apiKey == "" && apiKeyFile == "" {
						apiKey = strings.TrimSpace(settings.Auth.APIKey)
					}
					if apiKey != "" && apiKeyFile == "" && stateDir != "" {
						keyPath := filepath.Join(filepath.Clean(stateDir), omlxManagedAPIKeyFilename)
						if err := writePrivateFileAtomic(keyPath, []byte(apiKey+"\n")); err == nil {
							apiKeyFile = keyPath
						}
					}
					attachURL := candidateURL
					if outcome.resolvedBaseURL != "" {
						attachURL = outcome.resolvedBaseURL
					}
					backend, err := NewOMLXBackend(OMLXConfig{
						BaseURL:               attachURL,
						APIKey:                apiKey,
						APIKeyFile:            apiKeyFile,
						TotalMemoryBytes:      opts.TotalMemoryBytes,
						MaxContextTokens:      maxCtxTokens,
						RuntimeDescriptorPath: runtimeDescriptorPath,
						HTTPClient:            ensureOMLXDiscoveryLoopbackHTTPClientWithHooks(opts.HTTPClient, opts.detectLocalhostFamilies, opts.dialLoopback),
						Now:                   opts.Now,
					})
					if err != nil {
						return OMLXDiscoveryResult{}, err
					}
					return OMLXDiscoveryResult{
						Backend: backend,
						Mode:    OMLXDiscoveryAttached,
						BaseURL: backend.BaseURL(),
					}, nil
				case OMLXProbeConnRefused:
					// Confirmed no listener on settings.json port: eligible for Tier 3 managed fallback.
				case OMLXProbeCanceled:
					if err := omlxParentContextErr(ctx, time.Now()); err != nil {
						return OMLXDiscoveryResult{}, err
					}
					return OMLXDiscoveryResult{}, outcome.err
				case OMLXProbeInvalidEndpoint:
					// Invalid endpoint skipped identically to non-loopback settings.json entries.
				default:
					return OMLXDiscoveryResult{}, &OMLXAttachProbeError{
						BaseURL:    candidateURL,
						Status:     outcome.status,
						HTTPStatus: outcome.httpStatus,
						Attempts:   attempts,
						Cause:      outcome.err,
					}
				}
			}
		}
	}

	// Tier 3: Optional managed isolated `serve --headless` subprocess.
	if err := omlxParentContextErr(ctx, time.Now()); err != nil {
		return OMLXDiscoveryResult{}, err
	}
	autoStartRaw := strings.ToLower(strings.TrimSpace(omlxEnvValue(env, OMLXAutoStartEnvKey)))
	forceAutoStart := false
	switch autoStartRaw {
	case "0", "false", "off", "no", "disabled":
		return OMLXDiscoveryResult{Mode: OMLXDiscoveryNone}, nil
	case "1", "true", "on", "yes", "enabled":
		forceAutoStart = true
	}

	configuredBin := strings.TrimSpace(omlxEnvValue(env, OMLXBinEnvKey))
	appBundleCLI := strings.TrimSpace(opts.AppBundleCLIPath)
	if appBundleCLI == "" && runtime.GOOS == "darwin" {
		appBundleCLI = omlxAppBundleCLIPath
	}
	pathEnv := omlxEnvValue(env, "PATH")
	extraDirs := append([]string(nil), opts.ExtraBinDirs...)
	if stateDir != "" {
		extraDirs = append(extraDirs, filepath.Join(filepath.Clean(stateDir), "tools", "multimodal", "omlx", "venv", "bin"))
	}
	if len(extraDirs) > 0 {
		if strings.TrimSpace(pathEnv) != "" {
			pathEnv = strings.Join(extraDirs, string(os.PathListSeparator)) + string(os.PathListSeparator) + pathEnv
		} else {
			pathEnv = strings.Join(extraDirs, string(os.PathListSeparator))
		}
	}
	binary := resolveOMLXBinaryPathWithApp(configuredBin, homeDir, appBundleCLI, pathEnv)
	if binary == "" {
		return OMLXDiscoveryResult{Mode: OMLXDiscoveryNone}, nil
	}

	basePath := ""
	if stateDir != "" {
		basePath = filepath.Join(filepath.Clean(stateDir), "omlx")
	}
	modelDir := strings.TrimSpace(opts.ModelDir)
	if modelDir == "" && basePath != "" {
		modelDir = filepath.Join(basePath, "models")
	}
	if !forceAutoStart && !dirHasSubdirectory(modelDir) {
		return OMLXDiscoveryResult{Mode: OMLXDiscoveryNone}, nil
	}

	if err := omlxParentContextErr(ctx, time.Now()); err != nil {
		return OMLXDiscoveryResult{}, err
	}
	port, err := pickFreeLoopbackPort()
	if err != nil {
		return OMLXDiscoveryResult{}, fmt.Errorf("allocate loopback port for managed oMLX: %w", err)
	}
	apiKey := explicitKey
	apiKeyFile := explicitKeyFile
	if apiKey == "" && apiKeyFile != "" {
		if resolved := readLocalAPIKey(apiKeyFile); resolved != defaultDirectAPIKey {
			apiKey = resolved
		}
	}
	if apiKey == "" {
		// CD-01: oMLX v0.8.5 returns HTTP 401 on all /admin/api/* endpoints when
		// launched without --api-key. Generate an ephemeral per-launch key.
		generated, genErr := generateEphemeralOMLXAPIKey()
		if genErr != nil {
			return OMLXDiscoveryResult{}, fmt.Errorf("generate ephemeral oMLX api key: %w", genErr)
		}
		apiKey = generated
	}
	if stateDir != "" {
		if err := os.MkdirAll(filepath.Clean(stateDir), 0o700); err != nil {
			return OMLXDiscoveryResult{}, fmt.Errorf("create oMLX state directory: %w", err)
		}
		if apiKeyFile == "" {
			keyPath := filepath.Join(filepath.Clean(stateDir), omlxManagedAPIKeyFilename)
			if err := writePrivateFileAtomic(keyPath, []byte(apiKey+"\n")); err != nil {
				return OMLXDiscoveryResult{}, fmt.Errorf("persist oMLX api key file: %w", err)
			}
			apiKeyFile = keyPath
		}
	}
	if basePath != "" {
		if err := os.MkdirAll(basePath, 0o700); err != nil {
			return OMLXDiscoveryResult{}, fmt.Errorf("create isolated oMLX base path: %w", err)
		}
	}
	if modelDir != "" {
		if err := os.MkdirAll(modelDir, 0o700); err != nil {
			return OMLXDiscoveryResult{}, fmt.Errorf("create isolated oMLX model directory: %w", err)
		}
	}

	backend, err := NewOMLXBackend(OMLXConfig{
		BinaryPath:            binary,
		BasePath:              basePath,
		ModelDir:              modelDir,
		Host:                  OMLXDefaultHost,
		Port:                  port,
		APIKey:                apiKey,
		APIKeyFile:            apiKeyFile,
		NoHFCache:             true,
		TotalMemoryBytes:      opts.TotalMemoryBytes,
		MaxContextTokens:      maxCtxTokens,
		RuntimeDescriptorPath: runtimeDescriptorPath,
		HTTPClient:            opts.HTTPClient,
		Now:                   opts.Now,
	})
	if err != nil {
		return OMLXDiscoveryResult{}, err
	}
	if !opts.SkipStartManaged {
		if err := backend.Start(ctx, env); err != nil {
			return OMLXDiscoveryResult{}, err
		}
	}
	return OMLXDiscoveryResult{
		Backend: backend,
		Mode:    OMLXDiscoveryManaged,
		BaseURL: backend.BaseURL(),
		Binary:  binary,
	}, nil
}

// resolveOMLXBinaryPath locates the oMLX binary preferring the native app-bundle
// `omlx-cli` binary over the `~/.omlx/bin/omlx` shell wrapper because the shell
// wrapper overwrites OMLX_BASE_PATH with ~/Library/Application Support/oMLX/base-path (CD-11).
func resolveOMLXBinaryPath(configuredPath, homeDir string) string {
	configured := strings.TrimSpace(configuredPath)
	if configured == "" {
		configured = strings.TrimSpace(os.Getenv(OMLXBinEnvKey))
	}
	home := strings.TrimSpace(homeDir)
	if home == "" {
		if resolved, err := os.UserHomeDir(); err == nil {
			home = strings.TrimSpace(resolved)
		}
	}
	appBundleCLI := ""
	if runtime.GOOS == "darwin" {
		appBundleCLI = omlxAppBundleCLIPath
	}
	return resolveOMLXBinaryPathWithApp(configured, home, appBundleCLI, os.Getenv("PATH"))
}

func resolveOMLXBinaryPathWithApp(configuredPath, homeDir, appBundleCLI, pathEnv string) string {
	return resolveOMLXBinaryPathWithAppForOS(configuredPath, homeDir, appBundleCLI, pathEnv, runtime.GOOS)
}

func resolveOMLXBinaryPathWithAppForOS(configuredPath, homeDir, appBundleCLI, pathEnv, goos string) string {
	if configured := strings.TrimSpace(configuredPath); configured != "" {
		return resolveSingleExecutableForOS(configured, pathEnv, goos)
	}
	bareFallback := ""
	if appCLI := strings.TrimSpace(appBundleCLI); appCLI != "" {
		resolved, bare := resolveOMLXDirectExecutableCandidateForOS(appCLI, goos)
		if resolved != "" {
			return resolved
		}
		if bareFallback == "" && bare != "" {
			bareFallback = bare
		}
	}
	if home := strings.TrimSpace(homeDir); home != "" {
		wrapper := filepath.Join(home, ".omlx", "bin", "omlx")
		resolved, bare := resolveOMLXDirectExecutableCandidateForOS(wrapper, goos)
		if resolved != "" {
			return resolved
		}
		if bareFallback == "" && bare != "" {
			bareFallback = bare
		}
	}
	resolved, bare := lookupOMLXCandidatesInPathForOS([]string{"omlx-cli", "omlx"}, pathEnv, goos)
	if resolved != "" {
		return resolved
	}
	if bareFallback == "" && bare != "" {
		bareFallback = bare
	}
	return bareFallback
}

func resolveSingleExecutable(candidate, pathEnv string) string {
	return resolveSingleExecutableForOS(candidate, pathEnv, runtime.GOOS)
}

func resolveSingleExecutableForOS(candidate, pathEnv, goos string) string {
	if strings.ContainsAny(candidate, "\x00\r\n;|&$`<>") {
		return ""
	}
	for _, seg := range strings.Split(filepath.ToSlash(candidate), "/") {
		if seg == ".." {
			return ""
		}
	}
	if filepath.IsAbs(candidate) {
		return resolveOMLXDirectExecutableForOS(filepath.Clean(candidate), goos)
	}
	if strings.HasPrefix(candidate, "-") {
		return ""
	}
	return lookupOMLXInPathForOS(candidate, pathEnv, goos)
}

func lookupOMLXInPathForOS(name, pathEnv, goos string) string {
	resolved, bare := lookupOMLXCandidateInPathForOS(name, pathEnv, goos)
	if resolved != "" {
		return resolved
	}
	return bare
}

func lookupOMLXCandidatesInPathForOS(names []string, pathEnv, goos string) (string, string) {
	bareFallback := ""
	for _, name := range names {
		resolved, bare := lookupOMLXCandidateInPathForOS(name, pathEnv, goos)
		if resolved != "" {
			return resolved, ""
		}
		if bareFallback == "" && bare != "" {
			bareFallback = bare
		}
	}
	return "", bareFallback
}

func lookupOMLXCandidateInPathForOS(name, pathEnv, goos string) (string, string) {
	if strings.TrimSpace(pathEnv) == "" || strings.TrimSpace(name) == "" {
		return "", ""
	}
	dirs := splitOMLXPathListForOS(pathEnv, goos)
	if goos == "windows" {
		exts := windowsOMLXPathExts()
		if !hasOMLXWindowsExt(name) {
			bareFallback := ""
			for _, dir := range dirs {
				if dir == "" {
					continue
				}
				full := filepath.Join(dir, name)
				for _, ext := range exts {
					if match := matchOMLXExecutableFileForOS(full+ext, goos); match != "" {
						return match, ""
					}
				}
				if bareFallback == "" {
					bareFallback = matchOMLXExecutableFileForOS(full, goos)
				}
			}
			if goos == runtime.GOOS && pathEnv == os.Getenv("PATH") {
				if found, err := exec.LookPath(name); err == nil {
					if match := matchOMLXExecutableFileForOS(found, goos); match != "" {
						return match, ""
					}
				}
			}
			return "", bareFallback
		}
		for _, dir := range dirs {
			if dir == "" {
				continue
			}
			full := filepath.Join(dir, name)
			if match := matchOMLXExecutableFileForOS(full, goos); match != "" {
				return match, ""
			}
			for _, ext := range exts {
				if match := matchOMLXExecutableFileForOS(full+ext, goos); match != "" {
					return match, ""
				}
			}
		}
		if goos == runtime.GOOS && pathEnv == os.Getenv("PATH") {
			if found, err := exec.LookPath(name); err == nil {
				if match := matchOMLXExecutableFileForOS(found, goos); match != "" {
					return match, ""
				}
			}
		}
		return "", ""
	}
	for _, dir := range dirs {
		if dir == "" {
			continue
		}
		full := filepath.Join(dir, name)
		if isOMLXExecutableFileForOS(full, goos) {
			return full, ""
		}
	}
	if goos == runtime.GOOS && pathEnv == os.Getenv("PATH") {
		if found, err := exec.LookPath(name); err == nil && isOMLXExecutableFileForOS(found, goos) {
			return found, ""
		}
	}
	return "", ""
}

func splitOMLXPathListForOS(pathEnv, goos string) []string {
	if goos == "windows" && runtime.GOOS != "windows" && !strings.ContainsRune(pathEnv, os.PathListSeparator) && strings.Contains(pathEnv, ";") {
		return strings.Split(pathEnv, ";")
	}
	return filepath.SplitList(pathEnv)
}

func windowsOMLXPathExts() []string {
	if raw := os.Getenv("PATHEXT"); raw != "" {
		var exts []string
		for _, entry := range strings.Split(strings.ToLower(raw), ";") {
			if entry == "" {
				continue
			}
			if entry[0] != '.' {
				entry = "." + entry
			}
			exts = append(exts, entry)
		}
		if len(exts) > 0 {
			return exts
		}
	}
	return []string{".com", ".exe", ".bat", ".cmd"}
}

func isOMLXExecutableFile(path string) bool {
	return isOMLXExecutableFileForOS(path, runtime.GOOS)
}

func resolveOMLXDirectExecutableForOS(path, goos string) string {
	resolved, bare := resolveOMLXDirectExecutableCandidateForOS(path, goos)
	if resolved != "" {
		return resolved
	}
	return bare
}

func resolveOMLXDirectExecutableCandidateForOS(path, goos string) (string, string) {
	if goos == "windows" {
		exts := windowsOMLXPathExts()
		if !hasOMLXWindowsExt(path) {
			for _, ext := range exts {
				if match := matchOMLXExecutableFileForOS(path+ext, goos); match != "" {
					return match, ""
				}
			}
			return "", matchOMLXExecutableFileForOS(path, goos)
		}
		if match := matchOMLXExecutableFileForOS(path, goos); match != "" {
			return match, ""
		}
		for _, ext := range exts {
			if match := matchOMLXExecutableFileForOS(path+ext, goos); match != "" {
				return match, ""
			}
		}
		return "", ""
	}
	if isOMLXExecutableFileForOS(path, goos) {
		return path, ""
	}
	return "", ""
}

func matchOMLXExecutableFileForOS(path, goos string) string {
	if isOMLXExecutableFileForOS(path, goos) {
		return path
	}
	if goos == "windows" && runtime.GOOS != "windows" {
		dir := filepath.Dir(path)
		wantBase := filepath.Base(path)
		entries, err := os.ReadDir(dir)
		if err != nil {
			return ""
		}
		for _, entry := range entries {
			if strings.EqualFold(entry.Name(), wantBase) {
				candidate := filepath.Join(dir, entry.Name())
				if isOMLXExecutableFileForOS(candidate, goos) {
					return candidate
				}
			}
		}
	}
	return ""
}

func hasOMLXWindowsExt(file string) bool {
	i := strings.LastIndex(file, ".")
	if i < 0 {
		return false
	}
	return strings.LastIndexAny(file, `:/\`) < i
}

func isOMLXExecutableFileForOS(path string, goos string) bool {
	info, err := os.Stat(path)
	if err != nil || !info.Mode().IsRegular() {
		return false
	}
	if goos == "windows" {
		return true
	}
	if info.Mode()&0o111 == 0 {
		return false
	}
	if runtime.GOOS != "windows" {
		checkPath := path
		if !strings.Contains(checkPath, "/") {
			checkPath = "./" + checkPath
		}
		if _, err := exec.LookPath(checkPath); err != nil {
			return false
		}
	}
	return true
}

func readUserOMLXSettings(homeDir string) (omlxUserSettingsDoc, bool) {
	if strings.TrimSpace(homeDir) == "" {
		return omlxUserSettingsDoc{}, false
	}
	path := filepath.Join(filepath.Clean(homeDir), ".omlx", "settings.json")
	file, err := os.Open(path)
	if err != nil {
		return omlxUserSettingsDoc{}, false
	}
	defer func() { _ = file.Close() }()
	data, err := io.ReadAll(io.LimitReader(file, maxOMLXUserSettingsBytes+1))
	if err != nil || len(data) == 0 || len(data) > maxOMLXUserSettingsBytes {
		return omlxUserSettingsDoc{}, false
	}
	var doc omlxUserSettingsDoc
	if err := json.Unmarshal(data, &doc); err != nil {
		return omlxUserSettingsDoc{}, false
	}
	return doc, true
}

type omlxProbeOutcome struct {
	status          OMLXProbeStatus
	httpStatus      int
	resolvedBaseURL string
	err             error
}

func (o omlxProbeOutcome) transient() bool {
	switch o.status {
	case OMLXProbeTimeout, OMLXProbeConnReset, OMLXProbeBusyStatus:
		return true
	default:
		return false
	}
}

func omlxParentContextErr(ctx context.Context, now time.Time) error {
	if ctx == nil {
		return nil
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if dl, ok := ctx.Deadline(); ok && !dl.After(now) {
		if err := ctx.Err(); err != nil {
			return err
		}
		return context.DeadlineExceeded
	}
	return nil
}

func omlxAttemptDeadlineErr(probeCtx context.Context, attemptDeadline, now time.Time) error {
	if probeCtx != nil {
		if err := probeCtx.Err(); err != nil {
			return err
		}
	}
	if !attemptDeadline.IsZero() && !attemptDeadline.After(now) {
		if probeCtx != nil {
			if err := probeCtx.Err(); err != nil {
				return err
			}
		}
		return context.DeadlineExceeded
	}
	return nil
}

func probeOMLXAttachLoopback(ctx context.Context, baseURL string, configuredTimeout time.Duration, baseClient *http.Client) (omlxProbeOutcome, int) {
	return probeOMLXAttachLoopbackWithHooks(ctx, baseURL, configuredTimeout, baseClient, nil, nil)
}

func probeOMLXAttachLoopbackWithHooks(
	ctx context.Context,
	baseURL string,
	configuredTimeout time.Duration,
	baseClient *http.Client,
	detectFamilies omlxLocalhostFamilyDetector,
	rawDial omlxLoopbackDialFunc,
) (omlxProbeOutcome, int) {
	now := time.Now()
	if ctx == nil {
		ctx = context.Background()
	}
	if err := omlxParentContextErr(ctx, now); err != nil {
		return omlxProbeOutcome{status: OMLXProbeCanceled, err: err}, 0
	}
	endpoint := strings.TrimRight(baseURL, "/") + "/health"
	if validatedLoopbackURL(endpoint) == "" {
		return omlxProbeOutcome{status: OMLXProbeInvalidEndpoint}, 0
	}

	explicit := configuredTimeout > 0
	totalBudget := defaultOMLXAttachProbeTotalBudget
	if explicit {
		totalBudget = configuredTimeout
	}
	probeDeadline := now.Add(totalBudget)
	if parentDeadline, ok := ctx.Deadline(); ok && parentDeadline.Before(probeDeadline) {
		probeDeadline = parentDeadline
		totalBudget = probeDeadline.Sub(now)
	}

	initialTimeout := defaultOMLXAttachProbeTimeout
	backoff := defaultOMLXAttachProbeRetryBackoff
	maxRetryTimeout := defaultOMLXAttachProbeRetryTimeout
	if explicit || totalBudget < defaultOMLXAttachProbeTotalBudget {
		initialTimeout = totalBudget / 3
		if initialTimeout <= 0 {
			initialTimeout = totalBudget
		}
		backoff = min(defaultOMLXAttachProbeRetryBackoff, totalBudget/18)
		if explicit {
			maxRetryTimeout = totalBudget
		}
	}

	attempt1Deadline := now.Add(initialTimeout)
	if attempt1Deadline.After(probeDeadline) {
		attempt1Deadline = probeDeadline
	}
	first, issuedFirst := probeOMLXHealthLoopbackUntilWithHooks(ctx, endpoint, attempt1Deadline, baseClient, detectFamilies, rawDial)
	if !issuedFirst {
		return first, 0
	}
	if !first.transient() {
		return first, 1
	}
	postFirstNow := time.Now()
	if err := omlxParentContextErr(ctx, postFirstNow); err != nil {
		return omlxProbeOutcome{status: OMLXProbeCanceled, err: err}, 1
	}

	remaining := probeDeadline.Sub(postFirstNow)
	if remaining <= 0 {
		return first, 1
	}
	sleepDur := min(backoff, remaining/2)
	if sleepDur >= minOMLXAttachProbeRetryBackoff {
		if err := sleepOMLXProbeBackoff(ctx, sleepDur); err != nil {
			return omlxProbeOutcome{status: OMLXProbeCanceled, err: err}, 1
		}
	}

	retryStart := time.Now()
	if err := omlxParentContextErr(ctx, retryStart); err != nil {
		return omlxProbeOutcome{status: OMLXProbeCanceled, err: err}, 1
	}
	if !retryStart.Before(probeDeadline) {
		return first, 1
	}
	attempt2Deadline := probeDeadline
	if retryCap := retryStart.Add(maxRetryTimeout); retryCap.Before(attempt2Deadline) {
		attempt2Deadline = retryCap
	}
	second, issuedSecond := probeOMLXHealthLoopbackUntilWithHooks(ctx, endpoint, attempt2Deadline, baseClient, detectFamilies, rawDial)
	if !issuedSecond {
		if second.status == OMLXProbeCanceled {
			return second, 1
		}
		return first, 1
	}
	return second, 2
}

func probeOMLXHealthLoopback(ctx context.Context, baseURL string, timeout time.Duration, baseClient *http.Client) omlxProbeOutcome {
	return probeOMLXHealthLoopbackWithHooks(ctx, baseURL, timeout, baseClient, nil, nil)
}

func probeOMLXHealthLoopbackWithHooks(
	ctx context.Context,
	baseURL string,
	timeout time.Duration,
	baseClient *http.Client,
	detectFamilies omlxLocalhostFamilyDetector,
	rawDial omlxLoopbackDialFunc,
) omlxProbeOutcome {
	now := time.Now()
	if ctx == nil {
		ctx = context.Background()
	}
	if err := omlxParentContextErr(ctx, now); err != nil {
		return omlxProbeOutcome{status: OMLXProbeCanceled, err: err}
	}
	endpoint := strings.TrimRight(baseURL, "/") + "/health"
	if validatedLoopbackURL(endpoint) == "" {
		return omlxProbeOutcome{status: OMLXProbeInvalidEndpoint}
	}
	if timeout <= 0 {
		timeout = defaultOMLXAttachProbeTimeout
	}
	attemptDeadline := now.Add(timeout)
	if parentDeadline, ok := ctx.Deadline(); ok && parentDeadline.Before(attemptDeadline) {
		attemptDeadline = parentDeadline
	}
	outcome, _ := probeOMLXHealthLoopbackUntilWithHooks(ctx, endpoint, attemptDeadline, baseClient, detectFamilies, rawDial)
	return outcome
}

func probeOMLXHealthLoopbackUntilWithHooks(
	ctx context.Context,
	validatedEndpoint string,
	attemptDeadline time.Time,
	baseClient *http.Client,
	detectFamilies omlxLocalhostFamilyDetector,
	rawDial omlxLoopbackDialFunc,
) (omlxProbeOutcome, bool) {
	entryNow := time.Now()
	if err := omlxParentContextErr(ctx, entryNow); err != nil {
		return omlxProbeOutcome{status: OMLXProbeCanceled, err: err}, false
	}
	remaining := attemptDeadline.Sub(entryNow)
	if remaining <= 0 {
		return omlxProbeOutcome{status: OMLXProbeTimeout, err: context.DeadlineExceeded}, false
	}
	needV4, needV6 := true, true
	if target, ok := parseOMLXDialTarget(validatedEndpoint); ok && target.hasTarget && target.ip == nil {
		needV4, needV6 = resolveOMLXLocalhostFamilies(detectFamilies)
	}
	attemptFamilies := func() (bool, bool) {
		return needV4, needV6
	}
	probeCtx, cancel := context.WithDeadline(ctx, attemptDeadline)
	defer cancel()
	var connectedHost atomic.Pointer[string]
	recordConnectedHost := func(host string) {
		if host == "" {
			return
		}
		h := host
		connectedHost.CompareAndSwap(nil, &h)
	}
	client := wrapOneShotOMLXDiscoveryHTTPClientWithHooks(baseClient, remaining, attemptFamilies, rawDial, recordConnectedHost)
	client.Jar = nil
	defer closeOwnedHTTPTransport(client)
	traceCtx := httptrace.WithClientTrace(probeCtx, &httptrace.ClientTrace{
		GotConn: func(info httptrace.GotConnInfo) {
			if info.Conn == nil {
				return
			}
			if ip, _, _, ok := extractOMLXDialTCPAddr(info.Conn.RemoteAddr()); ok {
				recordConnectedHost(ip.String())
			}
		},
	})
	req, err := http.NewRequestWithContext(traceCtx, http.MethodGet, validatedEndpoint, nil)
	if err != nil {
		return omlxProbeOutcome{status: OMLXProbeInvalidEndpoint, err: err}, false
	}
	ApplyOMLXCacheStoreOffHeader(req.Header)
	resp, err := client.Do(req)
	if err != nil {
		return classifyOMLXProbeTransportErrorWithFamilies(ctx, probeCtx, attemptDeadline, time.Now(), validatedEndpoint, err, needV4, needV6), true
	}
	if resp.Body != nil {
		defer func() { _ = resp.Body.Close() }()
	}
	headerNow := time.Now()
	if parentErr := omlxParentContextErr(ctx, headerNow); parentErr != nil {
		return omlxProbeOutcome{status: OMLXProbeCanceled, err: parentErr}, true
	}
	switch {
	case resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden:
		return omlxProbeOutcome{status: OMLXProbeAuthRejected, httpStatus: resp.StatusCode}, true
	case resp.StatusCode == http.StatusTooManyRequests || (resp.StatusCode >= 500 && resp.StatusCode <= 599):
		return omlxProbeOutcome{status: OMLXProbeBusyStatus, httpStatus: resp.StatusCode}, true
	case resp.StatusCode != http.StatusOK:
		return omlxProbeOutcome{status: OMLXProbeUnexpectedResponse, httpStatus: resp.StatusCode}, true
	}
	if isOMLXHTMLResponseHeaders(resp.Header) {
		return omlxProbeOutcome{status: OMLXProbeUnexpectedHTML, httpStatus: http.StatusOK}, true
	}
	if attemptErr := omlxAttemptDeadlineErr(probeCtx, attemptDeadline, headerNow); attemptErr != nil {
		return omlxProbeOutcome{status: OMLXProbeTimeout, err: attemptErr}, true
	}
	var bodySample []byte
	var readErr error
	if resp.Body != nil {
		bodySample, readErr = io.ReadAll(io.LimitReader(resp.Body, maxOMLXAttachProbeBodyBytes))
	}
	doneNow := time.Now()
	if parentErr := omlxParentContextErr(ctx, doneNow); parentErr != nil {
		return omlxProbeOutcome{status: OMLXProbeCanceled, err: parentErr}, true
	}
	if isOMLXHTMLBodySample(bodySample) {
		return omlxProbeOutcome{status: OMLXProbeUnexpectedHTML, httpStatus: http.StatusOK}, true
	}
	if readErr != nil {
		return classifyOMLXProbeReadError(ctx, probeCtx, attemptDeadline, doneNow, readErr), true
	}
	if attemptErr := omlxAttemptDeadlineErr(probeCtx, attemptDeadline, doneNow); attemptErr != nil {
		return omlxProbeOutcome{status: OMLXProbeTimeout, err: attemptErr}, true
	}
	resolvedHost := ""
	if recorded := connectedHost.Load(); recorded != nil {
		resolvedHost = *recorded
	}
	return omlxProbeOutcome{
		status:          OMLXProbeHealthy,
		httpStatus:      http.StatusOK,
		resolvedBaseURL: resolvedOMLXProbeBaseURL(validatedEndpoint, resolvedHost),
	}, true
}

func resolvedOMLXProbeBaseURL(validatedEndpoint, connectedHost string) string {
	trimmedHost := strings.TrimPrefix(strings.TrimSuffix(strings.TrimSpace(connectedHost), "]"), "[")
	if trimmedHost == "" {
		return ""
	}
	ip := net.ParseIP(trimmedHost)
	if ip == nil || !ip.IsLoopback() {
		return ""
	}
	parsed, ok := parseLoopbackHTTPURL(validatedEndpoint, true)
	if !ok {
		return ""
	}
	hostLiteral := ip.String()
	if ip4 := ip.To4(); ip4 != nil {
		hostLiteral = ip4.String()
	}
	basePath := strings.TrimSuffix(parsed.Path, "/health")
	return parsed.Scheme + "://" + net.JoinHostPort(hostLiteral, parsed.Port()) + basePath
}

func detectOMLXLocalhostFamilies() (bool, bool) {
	return detectOMLXLocalhostFamiliesFromAddrs(net.InterfaceAddrs)
}

func detectOMLXLocalhostFamiliesFromAddrs(listAddrs func() ([]net.Addr, error)) (bool, bool) {
	if listAddrs == nil {
		return true, true
	}
	addrs, err := listAddrs()
	if err != nil {
		return true, true
	}
	var hasV4, hasV6 bool
	for _, addr := range addrs {
		var ip net.IP
		switch v := addr.(type) {
		case *net.IPNet:
			ip = v.IP
		case *net.IPAddr:
			ip = v.IP
		}
		if ip == nil || !ip.IsLoopback() {
			continue
		}
		if ip4 := ip.To4(); ip4 != nil {
			if ip4.Equal(net.IPv4(127, 0, 0, 1)) {
				hasV4 = true
			}
		} else if ip.Equal(net.IPv6loopback) {
			hasV6 = true
		}
	}
	return normalizeOMLXLocalhostFamilies(hasV4, hasV6)
}

func normalizeOMLXLocalhostFamilies(hasV4, hasV6 bool) (bool, bool) {
	if !hasV4 && !hasV6 {
		return true, true
	}
	return hasV4, hasV6
}

func resolveOMLXLocalhostFamilies(detect omlxLocalhostFamilyDetector) (bool, bool) {
	if detect == nil {
		return detectOMLXLocalhostFamilies()
	}
	return normalizeOMLXLocalhostFamilies(detect())
}

type omlxLoopbackDialCandidate struct {
	network string
	addr    string
	ip      string
}

func dialOMLXDiscoveryLoopback(timeout time.Duration, onConnected func(string)) func(ctx context.Context, network, address string) (net.Conn, error) {
	return dialOMLXDiscoveryLoopbackWithHooks(timeout, nil, nil, onConnected)
}

func dialOMLXDiscoveryLoopbackWithHooks(
	timeout time.Duration,
	detectFamilies omlxLocalhostFamilyDetector,
	rawDial omlxLoopbackDialFunc,
	onConnected func(string),
) func(ctx context.Context, network, address string) (net.Conn, error) {
	baseTimeout := timeout
	if baseTimeout <= 0 {
		baseTimeout = 5 * time.Second
	}
	return func(ctx context.Context, network, address string) (net.Conn, error) {
		switch network {
		case "tcp", "tcp4", "tcp6":
		default:
			return nil, fmt.Errorf("unsupported loopback dial network %q", network)
		}
		host, portStr, err := net.SplitHostPort(address)
		if err != nil {
			return nil, fmt.Errorf("invalid loopback dial target %q: %w", address, err)
		}
		port, err := strconv.Atoi(portStr)
		if err != nil || port < 1 || port > 65535 {
			return nil, fmt.Errorf("invalid loopback dial port %q", portStr)
		}
		if !isLoopbackHost(host) {
			return nil, fmt.Errorf("refusing non-loopback dial target %q", host)
		}
		trimmedHost := strings.TrimPrefix(strings.TrimSuffix(strings.TrimSpace(host), "]"), "[")
		var candidates []omlxLoopbackDialCandidate
		if ip := net.ParseIP(trimmedHost); ip != nil {
			if !ip.IsLoopback() {
				return nil, fmt.Errorf("refusing non-loopback dial target %q", host)
			}
			if !strings.Contains(trimmedHost, ":") {
				ip4 := ip.To4()
				if ip4 == nil {
					return nil, fmt.Errorf("invalid IPv4 loopback dial target %q", host)
				}
				candNet := "tcp4"
				if network == "tcp6" {
					candNet = "tcp6"
				}
				candidates = append(candidates, omlxLoopbackDialCandidate{
					network: candNet,
					addr:    net.JoinHostPort(ip4.String(), portStr),
					ip:      ip4.String(),
				})
			} else if ip4 := ip.To4(); ip4 != nil {
				candidates = append(candidates, omlxLoopbackDialCandidate{
					network: network,
					addr:    net.JoinHostPort(ip4.String(), portStr),
					ip:      ip4.String(),
				})
			} else {
				candNet := "tcp6"
				if network == "tcp4" {
					candNet = "tcp4"
				}
				candidates = append(candidates, omlxLoopbackDialCandidate{
					network: candNet,
					addr:    net.JoinHostPort(ip.String(), portStr),
					ip:      ip.String(),
				})
			}
		} else if strings.EqualFold(trimmedHost, "localhost") {
			switch network {
			case "tcp4":
				candidates = append(candidates, omlxLoopbackDialCandidate{
					network: "tcp4",
					addr:    net.JoinHostPort("127.0.0.1", portStr),
					ip:      "127.0.0.1",
				})
			case "tcp6":
				candidates = append(candidates, omlxLoopbackDialCandidate{
					network: "tcp6",
					addr:    net.JoinHostPort("::1", portStr),
					ip:      "::1",
				})
			default:
				hasV4, hasV6 := resolveOMLXLocalhostFamilies(detectFamilies)
				if hasV4 {
					candidates = append(candidates, omlxLoopbackDialCandidate{
						network: "tcp4",
						addr:    net.JoinHostPort("127.0.0.1", portStr),
						ip:      "127.0.0.1",
					})
				}
				if hasV6 {
					candidates = append(candidates, omlxLoopbackDialCandidate{
						network: "tcp6",
						addr:    net.JoinHostPort("::1", portStr),
						ip:      "::1",
					})
				}
			}
		}
		if len(candidates) == 0 {
			return nil, fmt.Errorf("loopback host %q resolved to no loopback candidates", host)
		}

		var dialErrs []error
		for idx, cand := range candidates {
			if idx > 0 {
				if ctxErr := ctx.Err(); ctxErr != nil {
					dialErrs = append(dialErrs, ctxErr)
					break
				}
			}
			stepTimeout := baseTimeout
			if dl, ok := ctx.Deadline(); ok {
				rem := time.Until(dl)
				if rem <= 0 {
					stepTimeout = 1 * time.Nanosecond
				} else if rem < stepTimeout {
					stepTimeout = rem
				}
			}
			if remainingCandidates := len(candidates) - idx; remainingCandidates > 1 && stepTimeout > 1*time.Nanosecond {
				if split := stepTimeout / time.Duration(remainingCandidates); split > 0 {
					stepTimeout = split
				}
			}
			var conn net.Conn
			var dialErr error
			if rawDial != nil {
				conn, dialErr = rawDial(ctx, stepTimeout, cand.network, cand.addr)
			} else {
				dialer := net.Dialer{Timeout: stepTimeout}
				conn, dialErr = dialer.DialContext(ctx, cand.network, cand.addr)
			}
			if dialErr == nil {
				if onConnected != nil {
					onConnected(cand.ip)
				}
				return conn, nil
			}
			dialErrs = append(dialErrs, dialErr)
		}
		if len(dialErrs) == 1 {
			return nil, dialErrs[0]
		}
		return nil, errors.Join(dialErrs...)
	}
}

func wrapOneShotOMLXDiscoveryHTTPClientWithHooks(
	base *http.Client,
	timeout time.Duration,
	detectFamilies omlxLocalhostFamilyDetector,
	rawDial omlxLoopbackDialFunc,
	onConnected func(string),
) *http.Client {
	client := wrapOneShotDirectLoopbackHTTPClient(base, timeout)
	if tr, ok := client.Transport.(*http.Transport); ok && tr != nil {
		hasCustomDial := false
		if base != nil {
			if baseTr, ok := base.Transport.(*http.Transport); ok && baseTr != nil && baseTr.DialContext != nil {
				hasCustomDial = true
			}
		}
		if !hasCustomDial {
			tr.DialContext = dialOMLXDiscoveryLoopbackWithHooks(timeout, detectFamilies, rawDial, onConnected)
		}
	}
	return client
}

func ensureOMLXDiscoveryLoopbackHTTPClientWithHooks(
	base *http.Client,
	detectFamilies omlxLocalhostFamilyDetector,
	rawDial omlxLoopbackDialFunc,
) *http.Client {
	if base == nil {
		tr := http.DefaultTransport.(*http.Transport).Clone()
		tr.Proxy = nil
		tr.DialContext = dialOMLXDiscoveryLoopbackWithHooks(0, detectFamilies, rawDial, nil)
		return &http.Client{Transport: tr}
	}
	if base.Transport == nil {
		cloned := *base
		tr := http.DefaultTransport.(*http.Transport).Clone()
		tr.Proxy = nil
		tr.DialContext = dialOMLXDiscoveryLoopbackWithHooks(0, detectFamilies, rawDial, nil)
		cloned.Transport = tr
		return &cloned
	}
	if tr, ok := base.Transport.(*http.Transport); ok && tr != nil && tr.DialContext == nil {
		cloned := *base
		trClone := tr.Clone()
		trClone.Proxy = nil
		trClone.DialContext = dialOMLXDiscoveryLoopbackWithHooks(0, detectFamilies, rawDial, nil)
		cloned.Transport = trClone
		return &cloned
	}
	return base
}

func classifyOMLXProbeTransportError(parentCtx, probeCtx context.Context, attemptDeadline, now time.Time, validatedEndpoint string, err error) omlxProbeOutcome {
	needV4, needV6 := true, true
	if target, ok := parseOMLXDialTarget(validatedEndpoint); ok && target.hasTarget && target.ip == nil {
		needV4, needV6 = detectOMLXLocalhostFamilies()
	}
	return classifyOMLXProbeTransportErrorWithFamilies(parentCtx, probeCtx, attemptDeadline, now, validatedEndpoint, err, needV4, needV6)
}

func classifyOMLXProbeTransportErrorWithFamilies(
	parentCtx, probeCtx context.Context,
	attemptDeadline, now time.Time,
	validatedEndpoint string,
	err error,
	needV4, needV6 bool,
) omlxProbeOutcome {
	if parentErr := omlxParentContextErr(parentCtx, now); parentErr != nil {
		return omlxProbeOutcome{status: OMLXProbeCanceled, err: parentErr}
	}
	if attemptErr := omlxAttemptDeadlineErr(probeCtx, attemptDeadline, now); attemptErr != nil {
		return omlxProbeOutcome{status: OMLXProbeTimeout, err: attemptErr}
	}
	if isOMLXProbeTimeout(probeCtx, attemptDeadline, now, err) {
		return omlxProbeOutcome{status: OMLXProbeTimeout, err: err}
	}
	if isOMLXProbeConnRefusedAtEndpointWithFamilies(err, validatedEndpoint, runtime.GOOS, needV4, needV6) {
		return omlxProbeOutcome{status: OMLXProbeConnRefused, err: err}
	}
	if isOMLXProbeConnResetOrEOF(err) {
		return omlxProbeOutcome{status: OMLXProbeConnReset, err: err}
	}
	return omlxProbeOutcome{status: OMLXProbeUnexpectedResponse, err: err}
}

func classifyOMLXProbeReadError(parentCtx, probeCtx context.Context, attemptDeadline, now time.Time, err error) omlxProbeOutcome {
	if parentErr := omlxParentContextErr(parentCtx, now); parentErr != nil {
		return omlxProbeOutcome{status: OMLXProbeCanceled, err: parentErr}
	}
	if attemptErr := omlxAttemptDeadlineErr(probeCtx, attemptDeadline, now); attemptErr != nil {
		return omlxProbeOutcome{status: OMLXProbeTimeout, err: attemptErr}
	}
	if isOMLXProbeTimeout(probeCtx, attemptDeadline, now, err) {
		return omlxProbeOutcome{status: OMLXProbeTimeout, err: err}
	}
	if isOMLXProbeConnResetOrEOF(err) {
		return omlxProbeOutcome{status: OMLXProbeConnReset, err: err}
	}
	return omlxProbeOutcome{status: OMLXProbeUnexpectedResponse, err: err}
}

type omlxDialTarget struct {
	hasTarget bool
	endpoint  string
	ip        net.IP
	isIPv4    bool
	port      int
}

type omlxRefusalBranchEvidence struct {
	sawTCPDial        bool
	dialIsIPv4        bool
	sawConnectSyscall bool
}

type omlxRefusedFamilies struct {
	sawIPv4 bool
	sawIPv6 bool
}

func canonicalOMLXProbeURL(parsed *url.URL) string {
	return parsed.Scheme + "://" + strings.ToLower(parsed.Host) + parsed.Path
}

func parseOMLXDialTarget(targetEndpoint string) (omlxDialTarget, bool) {
	if strings.TrimSpace(targetEndpoint) == "" {
		return omlxDialTarget{}, true
	}
	parsed, ok := parseLoopbackHTTPURL(targetEndpoint, true)
	if !ok {
		return omlxDialTarget{}, false
	}
	port, err := strconv.Atoi(parsed.Port())
	if err != nil || port < 1 || port > 65535 {
		return omlxDialTarget{}, false
	}
	host := parsed.Hostname()
	var ip net.IP
	isIPv4 := false
	if !strings.EqualFold(host, "localhost") {
		ip = net.ParseIP(host)
		if ip == nil || !ip.IsLoopback() {
			return omlxDialTarget{}, false
		}
		if strings.Contains(host, ":") {
			if ip.To4() != nil {
				return omlxDialTarget{}, false
			}
		} else {
			ip4 := ip.To4()
			if ip4 == nil {
				return omlxDialTarget{}, false
			}
			ip = ip4
			isIPv4 = true
		}
	}
	return omlxDialTarget{
		hasTarget: true,
		endpoint:  canonicalOMLXProbeURL(parsed),
		ip:        ip,
		isIPv4:    isIPv4,
		port:      port,
	}, true
}

func isOMLXProbeConnRefusedForOS(err error, goos string) bool {
	return isOMLXProbeConnRefusedAtEndpointForOS(err, "", goos)
}

func isOMLXProbeConnRefusedAtEndpointForOS(err error, targetEndpoint, goos string) bool {
	needV4, needV6 := true, true
	if target, ok := parseOMLXDialTarget(targetEndpoint); ok && target.hasTarget && target.ip == nil {
		needV4, needV6 = detectOMLXLocalhostFamilies()
	}
	return isOMLXProbeConnRefusedAtEndpointWithFamilies(err, targetEndpoint, goos, needV4, needV6)
}

func isOMLXProbeConnRefusedAtEndpointWithFamilies(err error, targetEndpoint, goos string, needV4, needV6 bool) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, context.Canceled) ||
		errors.Is(err, context.DeadlineExceeded) ||
		errors.Is(err, os.ErrDeadlineExceeded) ||
		errors.Is(err, syscall.ETIMEDOUT) ||
		errors.Is(err, windowsWSAETIMEDOUT) {
		return false
	}
	target, ok := parseOMLXDialTarget(targetEndpoint)
	if !ok {
		return false
	}
	if !needV4 && !needV6 {
		needV4, needV6 = true, true
	}
	var families omlxRefusedFamilies
	if !walkOMLXConnRefusedBranch(err, goos, target, omlxRefusalBranchEvidence{}, &families, 0) {
		return false
	}
	if target.hasTarget && target.ip == nil {
		if (needV4 && !families.sawIPv4) || (needV6 && !families.sawIPv6) {
			return false
		}
	}
	return true
}

func walkOMLXConnRefusedBranch(cur error, goos string, target omlxDialTarget, ev omlxRefusalBranchEvidence, families *omlxRefusedFamilies, depth int) bool {
	if cur == nil || depth > 64 {
		return false
	}
	if tc, ok := any(cur).(interface{ Timeout() bool }); ok && tc.Timeout() {
		return false
	}
	switch node := any(cur).(type) {
	case *url.Error:
		if node == nil || ev.sawTCPDial || ev.sawConnectSyscall || node.Err == nil {
			return false
		}
		if node.URL != "" {
			parsedURL, ok := parseLoopbackHTTPURL(node.URL, true)
			if !ok {
				return false
			}
			if target.hasTarget && canonicalOMLXProbeURL(parsedURL) != target.endpoint {
				return false
			}
		}
		return walkOMLXConnRefusedBranch(node.Err, goos, target, ev, families, depth+1)
	case *net.OpError:
		if node == nil || ev.sawTCPDial || ev.sawConnectSyscall || node.Op != "dial" || node.Err == nil {
			return false
		}
		isIPv4, matched := matchesOMLXLoopbackDialOp(node.Net, node.Addr, target)
		if !matched {
			return false
		}
		ev.sawTCPDial = true
		ev.dialIsIPv4 = isIPv4
		return walkOMLXConnRefusedBranch(node.Err, goos, target, ev, families, depth+1)
	case *os.SyscallError:
		if node == nil || !ev.sawTCPDial || ev.sawConnectSyscall || !isOMLXDialSyscallName(node.Syscall) || node.Err == nil {
			return false
		}
		ev.sawConnectSyscall = true
		return walkOMLXConnRefusedBranch(node.Err, goos, target, ev, families, depth+1)
	case *os.PathError, *os.LinkError, *net.DNSError, *net.AddrError, net.InvalidAddrError, *net.ParseError:
		return false
	case syscall.Errno:
		if !ev.sawTCPDial || !ev.sawConnectSyscall {
			return false
		}
		if !isOMLXRefusedErrno(node, goos) {
			return false
		}
		if families != nil {
			if ev.dialIsIPv4 {
				families.sawIPv4 = true
			} else {
				families.sawIPv6 = true
			}
		}
		return true
	}
	if ev.sawConnectSyscall {
		return false
	}
	if mu, ok := cur.(interface{ Unwrap() []error }); ok {
		children := mu.Unwrap()
		nonNilChildren := 0
		for _, child := range children {
			if child == nil {
				continue
			}
			nonNilChildren++
			if !walkOMLXConnRefusedBranch(child, goos, target, ev, families, depth+1) {
				return false
			}
		}
		return nonNilChildren > 0
	}
	if ev.sawTCPDial || ev.sawConnectSyscall {
		return false
	}
	if su, ok := cur.(interface{ Unwrap() error }); ok {
		if next := su.Unwrap(); next != nil {
			return walkOMLXConnRefusedBranch(next, goos, target, ev, families, depth+1)
		}
	}
	return false
}

func isOMLXTCPNetworkForFamily(network string, isIPv4 bool) bool {
	switch network {
	case "tcp":
		return true
	case "tcp4":
		return isIPv4
	case "tcp6":
		return !isIPv4
	default:
		return false
	}
}

func extractOMLXDialTCPAddr(addr net.Addr) (net.IP, bool, int, bool) {
	if addr == nil {
		return nil, false, 0, false
	}
	if tcpAddr, ok := addr.(*net.TCPAddr); ok {
		if tcpAddr == nil || tcpAddr.IP == nil || !tcpAddr.IP.IsLoopback() || tcpAddr.Port <= 0 || tcpAddr.Port > 65535 {
			return nil, false, 0, false
		}
		if ip4 := tcpAddr.IP.To4(); ip4 != nil {
			if tcpAddr.Zone != "" {
				return nil, false, 0, false
			}
			return ip4, true, tcpAddr.Port, true
		}
		return tcpAddr.IP, false, tcpAddr.Port, true
	}
	host, portStr, err := net.SplitHostPort(addr.String())
	if err != nil || host == "" {
		return nil, false, 0, false
	}
	port, err := strconv.Atoi(portStr)
	if err != nil || port <= 0 || port > 65535 {
		return nil, false, 0, false
	}
	hasZone := false
	if zoneIdx := strings.IndexByte(host, '%'); zoneIdx >= 0 {
		if zoneIdx == len(host)-1 {
			return nil, false, 0, false
		}
		hasZone = true
		host = host[:zoneIdx]
	}
	ip := net.ParseIP(host)
	if ip == nil || !ip.IsLoopback() {
		return nil, false, 0, false
	}
	if strings.Contains(host, ":") {
		if ip.To4() != nil {
			return nil, false, 0, false
		}
		return ip, false, port, true
	}
	ip4 := ip.To4()
	if ip4 == nil || hasZone {
		return nil, false, 0, false
	}
	return ip4, true, port, true
}

func matchesOMLXLoopbackDialOp(opNet string, addr net.Addr, target omlxDialTarget) (bool, bool) {
	ip, isIPv4, port, ok := extractOMLXDialTCPAddr(addr)
	if !ok {
		return false, false
	}
	if !isOMLXTCPNetworkForFamily(opNet, isIPv4) || !isOMLXTCPNetworkForFamily(addr.Network(), isIPv4) {
		return false, false
	}
	if !target.hasTarget {
		return isIPv4, true
	}
	if port != target.port {
		return false, false
	}
	if target.ip != nil {
		return isIPv4, isIPv4 == target.isIPv4 && ip.Equal(target.ip)
	}
	if isIPv4 {
		return true, ip.Equal(net.IPv4(127, 0, 0, 1))
	}
	return false, ip.Equal(net.IPv6loopback)
}

func isOMLXRefusedErrno(errno syscall.Errno, goos string) bool {
	if errno == syscall.ECONNREFUSED || errno == wsaeConnRefused {
		return true
	}
	return goos == "windows" && errno == windowsErrorConnectionRefused
}

func isOMLXDialSyscallName(name string) bool {
	return strings.EqualFold(name, "connect") || strings.EqualFold(name, "connectex")
}

func isOMLXProbeTimeout(probeCtx context.Context, attemptDeadline, now time.Time, err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, context.DeadlineExceeded) ||
		errors.Is(err, os.ErrDeadlineExceeded) ||
		errors.Is(err, syscall.ETIMEDOUT) ||
		errors.Is(err, windowsWSAETIMEDOUT) {
		return true
	}
	if hasNestedOMLXTimeout(err) {
		return true
	}
	return omlxAttemptDeadlineErr(probeCtx, attemptDeadline, now) != nil
}

func hasNestedOMLXTimeout(err error) bool {
	type timeoutClassifier interface {
		Timeout() bool
	}
	type singleUnwrapper interface {
		Unwrap() error
	}
	type multiUnwrapper interface {
		Unwrap() []error
	}
	stack := []error{err}
	for len(stack) > 0 {
		cur := stack[len(stack)-1]
		stack = stack[:len(stack)-1]
		if cur == nil {
			continue
		}
		if tc, ok := cur.(timeoutClassifier); ok && tc.Timeout() {
			return true
		}
		if mu, ok := cur.(multiUnwrapper); ok {
			stack = append(stack, mu.Unwrap()...)
			continue
		}
		if su, ok := cur.(singleUnwrapper); ok {
			if next := su.Unwrap(); next != nil {
				stack = append(stack, next)
			}
		}
	}
	return false
}

func isOMLXProbeConnResetOrEOF(err error) bool {
	return isOMLXProbeConnResetOrEOFForOS(err, runtime.GOOS)
}

func isOMLXProbeConnResetOrEOFForOS(err error, goos string) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, io.EOF) ||
		errors.Is(err, io.ErrUnexpectedEOF) ||
		errors.Is(err, syscall.ECONNRESET) ||
		errors.Is(err, syscall.ECONNABORTED) ||
		errors.Is(err, syscall.EPIPE) ||
		errors.Is(err, windowsWSAECONNRESET) ||
		errors.Is(err, windowsWSAECONNABORTED) {
		return true
	}
	return goos == "windows" && errors.Is(err, windowsErrorNetnameDeleted)
}

func isOMLXHTMLResponseHeaders(hdr http.Header) bool {
	for _, v := range hdr.Values("Content-Type") {
		if isOMLXHTMLMediaType(v) {
			return true
		}
	}
	return false
}

func isOMLXHTMLMediaType(contentType string) bool {
	rawCT := strings.TrimFunc(contentType, isOMLXMarkupTrimRune)
	if rawCT == "" {
		return false
	}
	if mediaType, _, err := mime.ParseMediaType(rawCT); err == nil {
		return isOMLXMarkupMediaTypeName(mediaType)
	}
	for _, part := range strings.Split(rawCT, ",") {
		candidate := part
		if semi := strings.IndexByte(candidate, ';'); semi >= 0 {
			candidate = candidate[:semi]
		}
		if isOMLXMarkupMediaTypeName(candidate) {
			return true
		}
	}
	return false
}

func isOMLXMarkupMediaTypeName(mediaType string) bool {
	mt := strings.ToLower(strings.TrimFunc(mediaType, isOMLXMarkupTrimRune))
	switch mt {
	case "text/html", "application/xhtml+xml", "text/xml", "application/xml":
		return true
	default:
		return strings.Contains(mt, "/") && strings.HasSuffix(mt, "+xml")
	}
}

func isOMLXMarkupTrimRune(r rune) bool {
	return r <= 0x20 || r == 0x7f || r == '\ufeff' || unicode.IsSpace(r)
}

func isOMLXHTMLBodySample(sample []byte) bool {
	truncated := len(sample) >= maxOMLXAttachProbeBodyBytes
	trimmed := stripOMLXMarkupPreamble(sample)
	if len(trimmed) == 0 {
		return truncated
	}
	if trimmed[0] == '<' {
		return true
	}
	return truncated && isPartialOMLXPreambleAtCap(trimmed)
}

func stripOMLXMarkupPreamble(sample []byte) []byte {
	cur := sample
	for len(cur) > 0 {
		if cur[0] <= 0x20 || cur[0] == 0x7f {
			cur = cur[1:]
			continue
		}
		switch {
		case bytes.HasPrefix(cur, []byte("\xef\xbb\xbf")):
			cur = cur[3:]
			continue
		case bytes.HasPrefix(cur, []byte("\xfe\xff")), bytes.HasPrefix(cur, []byte("\xff\xfe")):
			cur = cur[2:]
			continue
		}
		r, size := utf8.DecodeRune(cur)
		if r != utf8.RuneError && size > 1 && unicode.IsSpace(r) {
			cur = cur[size:]
			continue
		}
		break
	}
	return cur
}

func isPartialOMLXPreambleAtCap(buf []byte) bool {
	switch len(buf) {
	case 1:
		switch buf[0] {
		case 0xc2, 0xe1, 0xe2, 0xe3, 0xef, 0xfe, 0xff:
			return true
		}
	case 2:
		switch {
		case buf[0] == 0xef && buf[1] == 0xbb,
			buf[0] == 0xe1 && buf[1] == 0x9a,
			buf[0] == 0xe2 && (buf[1] == 0x80 || buf[1] == 0x81),
			buf[0] == 0xe3 && buf[1] == 0x80:
			return true
		}
	}
	return false
}

func sleepOMLXProbeBackoff(ctx context.Context, d time.Duration) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if d <= 0 {
		return nil
	}
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return ctx.Err()
	}
}

func dirHasSubdirectory(dir string) bool {
	if strings.TrimSpace(dir) == "" {
		return false
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return false
	}
	for _, entry := range entries {
		if entry.IsDir() && !strings.HasPrefix(entry.Name(), ".") {
			return true
		}
		if entry.Type()&os.ModeSymlink != 0 && !strings.HasPrefix(entry.Name(), ".") {
			if info, statErr := os.Stat(filepath.Join(dir, entry.Name())); statErr == nil && info.IsDir() {
				return true
			}
		}
	}
	return false
}

func pickFreeLoopbackPort() (int, error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return 0, err
	}
	defer func() { _ = ln.Close() }()
	addr, ok := ln.Addr().(*net.TCPAddr)
	if !ok || addr.Port <= 0 {
		return 0, errors.New("unexpected loopback listener address")
	}
	return addr.Port, nil
}

func generateEphemeralOMLXAPIKey() (string, error) {
	var raw [24]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", err
	}
	return "omlx-" + hex.EncodeToString(raw[:]), nil
}

func writePrivateFileAtomic(path string, content []byte) error {
	cleaned := filepath.Clean(path)
	dir := filepath.Dir(cleaned)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, "."+filepath.Base(cleaned)+".tmp-*")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	keep := false
	defer func() {
		if !keep {
			_ = os.Remove(tmpPath)
		}
	}()
	if runtime.GOOS != "windows" {
		if err := tmp.Chmod(0o600); err != nil {
			_ = tmp.Close()
			return err
		}
	}
	if _, err := tmp.Write(content); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, cleaned); err != nil {
		return err
	}
	keep = true
	return nil
}

func omlxEnvValue(env map[string]string, key string) string {
	if len(env) == 0 {
		return ""
	}
	if v, ok := env[key]; ok {
		return v
	}
	for k, v := range env {
		if strings.EqualFold(k, key) {
			return v
		}
	}
	return ""
}

func parseOMLXPositiveUint64(raw string) uint64 {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return 0
	}
	v, err := strconv.ParseUint(trimmed, 10, 64)
	if err != nil || v == 0 {
		return 0
	}
	return v
}

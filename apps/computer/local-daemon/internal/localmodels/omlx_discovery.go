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
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"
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
type OMLXDiscoveryOptions struct {
	Environment      map[string]string
	StateDirectory   string
	ModelDir         string
	HomeDir          string
	AppBundleCLIPath string
	ExtraBinDirs     []string
	TotalMemoryBytes uint64
	ProbeTimeout     time.Duration
	HTTPClient       *http.Client
	SkipStartManaged bool
	Now              func() time.Time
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
			HTTPClient:            opts.HTTPClient,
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
				if ip := net.ParseIP(trimmedHost); ip != nil && ip.IsLoopback() {
					if ip.To4() != nil {
						probeHost = ip.String()
					} else {
						probeHost = "[" + ip.String() + "]"
					}
				}
				candidateURL := fmt.Sprintf("http://%s:%d", probeHost, port)
				outcome, attempts := probeOMLXAttachLoopback(ctx, candidateURL, opts.ProbeTimeout, opts.HTTPClient)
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
					backend, err := NewOMLXBackend(OMLXConfig{
						BaseURL:               candidateURL,
						APIKey:                apiKey,
						APIKeyFile:            apiKeyFile,
						TotalMemoryBytes:      opts.TotalMemoryBytes,
						MaxContextTokens:      maxCtxTokens,
						RuntimeDescriptorPath: runtimeDescriptorPath,
						HTTPClient:            opts.HTTPClient,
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
	status     OMLXProbeStatus
	httpStatus int
	err        error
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
	first, issuedFirst := probeOMLXHealthLoopbackUntil(ctx, endpoint, attempt1Deadline, baseClient)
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
	second, issuedSecond := probeOMLXHealthLoopbackUntil(ctx, endpoint, attempt2Deadline, baseClient)
	if !issuedSecond {
		if second.status == OMLXProbeCanceled {
			return second, 1
		}
		return first, 1
	}
	return second, 2
}

func probeOMLXHealthLoopback(ctx context.Context, baseURL string, timeout time.Duration, baseClient *http.Client) omlxProbeOutcome {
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
	outcome, _ := probeOMLXHealthLoopbackUntil(ctx, endpoint, attemptDeadline, baseClient)
	return outcome
}

func probeOMLXHealthLoopbackUntil(ctx context.Context, validatedEndpoint string, attemptDeadline time.Time, baseClient *http.Client) (omlxProbeOutcome, bool) {
	entryNow := time.Now()
	if err := omlxParentContextErr(ctx, entryNow); err != nil {
		return omlxProbeOutcome{status: OMLXProbeCanceled, err: err}, false
	}
	remaining := attemptDeadline.Sub(entryNow)
	if remaining <= 0 {
		return omlxProbeOutcome{status: OMLXProbeTimeout, err: context.DeadlineExceeded}, false
	}
	probeCtx, cancel := context.WithDeadline(ctx, attemptDeadline)
	defer cancel()
	client := wrapOneShotDirectLoopbackHTTPClient(baseClient, remaining)
	client.Jar = nil
	defer closeOwnedHTTPTransport(client)
	req, err := http.NewRequestWithContext(probeCtx, http.MethodGet, validatedEndpoint, nil)
	if err != nil {
		return omlxProbeOutcome{status: OMLXProbeInvalidEndpoint, err: err}, false
	}
	ApplyOMLXCacheStoreOffHeader(req.Header)
	resp, err := client.Do(req)
	if err != nil {
		return classifyOMLXProbeTransportError(ctx, probeCtx, attemptDeadline, time.Now(), err), true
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
	if isOMLXHTMLMediaType(resp.Header.Get("Content-Type")) {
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
	return omlxProbeOutcome{status: OMLXProbeHealthy, httpStatus: http.StatusOK}, true
}

func classifyOMLXProbeTransportError(parentCtx, probeCtx context.Context, attemptDeadline, now time.Time, err error) omlxProbeOutcome {
	if parentErr := omlxParentContextErr(parentCtx, now); parentErr != nil {
		return omlxProbeOutcome{status: OMLXProbeCanceled, err: parentErr}
	}
	if isOMLXProbeConnRefused(err) {
		return omlxProbeOutcome{status: OMLXProbeConnRefused, err: err}
	}
	if isOMLXProbeTimeout(probeCtx, attemptDeadline, now, err) {
		return omlxProbeOutcome{status: OMLXProbeTimeout, err: err}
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
	if isOMLXProbeTimeout(probeCtx, attemptDeadline, now, err) {
		return omlxProbeOutcome{status: OMLXProbeTimeout, err: err}
	}
	if isOMLXProbeConnResetOrEOF(err) {
		return omlxProbeOutcome{status: OMLXProbeConnReset, err: err}
	}
	return omlxProbeOutcome{status: OMLXProbeUnexpectedResponse, err: err}
}

func isOMLXProbeConnRefused(err error) bool {
	return isOMLXProbeConnRefusedForOS(err, runtime.GOOS)
}

func isOMLXProbeConnRefusedForOS(err error, goos string) bool {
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
	hasLeaf := false
	allRefused := walkOMLXConnRefusedTree(err, goos, 0, &hasLeaf)
	return hasLeaf && allRefused
}

func walkOMLXConnRefusedTree(cur error, goos string, depth int, hasLeaf *bool) bool {
	if cur == nil {
		return true
	}
	if depth > 64 {
		return false
	}
	if tc, ok := any(cur).(interface{ Timeout() bool }); ok && tc.Timeout() {
		return false
	}
	switch node := any(cur).(type) {
	case *net.OpError:
		if node == nil || node.Op != "dial" {
			return false
		}
	case *os.SyscallError:
		if node == nil || !isOMLXDialSyscallName(node.Syscall) {
			return false
		}
	}
	if mu, ok := cur.(interface{ Unwrap() []error }); ok {
		children := mu.Unwrap()
		nonNilChildren := 0
		for _, child := range children {
			if child == nil {
				continue
			}
			nonNilChildren++
			if !walkOMLXConnRefusedTree(child, goos, depth+1, hasLeaf) {
				return false
			}
		}
		if nonNilChildren > 0 {
			return true
		}
	}
	if su, ok := cur.(interface{ Unwrap() error }); ok {
		if next := su.Unwrap(); next != nil {
			return walkOMLXConnRefusedTree(next, goos, depth+1, hasLeaf)
		}
	}
	*hasLeaf = true
	if errors.Is(cur, syscall.ECONNREFUSED) || errors.Is(cur, wsaeConnRefused) {
		return true
	}
	return goos == "windows" && errors.Is(cur, windowsErrorConnectionRefused)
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

func isOMLXHTMLMediaType(contentType string) bool {
	rawCT := strings.TrimSpace(contentType)
	if rawCT == "" {
		return false
	}
	mediaType, _, err := mime.ParseMediaType(rawCT)
	if err != nil {
		if semi := strings.IndexByte(rawCT, ';'); semi >= 0 {
			mediaType = strings.TrimSpace(rawCT[:semi])
		} else {
			mediaType = rawCT
		}
	}
	return strings.EqualFold(mediaType, "text/html") || strings.EqualFold(mediaType, "application/xhtml+xml")
}

var omlxHTMLTagNames = []string{
	"html",
	"head",
	"body",
	"title",
	"meta",
	"link",
	"base",
	"style",
	"script",
	"noscript",
	"template",
	"main",
	"header",
	"footer",
	"nav",
	"section",
	"article",
	"aside",
	"div",
	"span",
	"p",
	"pre",
	"blockquote",
	"h1",
	"h2",
	"h3",
	"h4",
	"h5",
	"h6",
	"hgroup",
	"ul",
	"ol",
	"li",
	"dl",
	"table",
	"form",
	"fieldset",
	"dialog",
	"details",
	"a",
	"b",
	"i",
	"strong",
	"em",
	"code",
	"br",
	"hr",
	"img",
	"svg",
	"math",
	"canvas",
	"object",
	"embed",
	"video",
	"audio",
	"figure",
	"iframe",
	"frameset",
	"frame",
	"noframes",
	"center",
	"font",
}

func isOMLXHTMLBodySample(sample []byte) bool {
	truncated := len(sample) >= maxOMLXAttachProbeBodyBytes
	sawMarkupPreamble := false
	trimmed := sample
	for {
		next := bytes.TrimLeft(trimmed, " \t\r\n\f")
		if afterBOM, ok := bytes.CutPrefix(next, []byte("\xef\xbb\xbf")); ok {
			next = afterBOM
		}
		switch {
		case bytes.HasPrefix(next, []byte("<!-->")):
			sawMarkupPreamble = true
			next = next[5:]
		case bytes.HasPrefix(next, []byte("<!--->")):
			sawMarkupPreamble = true
			next = next[6:]
		case bytes.HasPrefix(next, []byte("<!--")):
			advance, closed := findOMLXHTMLCommentEnd(next[4:])
			if !closed {
				return true
			}
			sawMarkupPreamble = true
			next = next[4+advance:]
		case bytes.HasPrefix(next, []byte("<?")):
			end := bytes.Index(next[2:], []byte("?>"))
			if end < 0 {
				return true
			}
			sawMarkupPreamble = true
			next = next[2+end+2:]
		}
		if len(next) == len(trimmed) {
			break
		}
		trimmed = next
	}
	if len(trimmed) == 0 {
		return truncated || sawMarkupPreamble
	}
	if hasCaseInsensitiveHTMLDoctypePrefix(trimmed) ||
		hasCaseInsensitiveHTMLTag(trimmed) ||
		hasCaseInsensitiveNamespacedXHTMLTag(trimmed) {
		return true
	}
	if truncated || sawMarkupPreamble {
		const utf8BOM = "\xef\xbb\xbf"
		if len(trimmed) < len(utf8BOM) && bytes.Equal(trimmed, []byte(utf8BOM[:len(trimmed)])) {
			return true
		}
		if len(trimmed) == 1 && trimmed[0] == '<' {
			return true
		}
	}
	if len(trimmed) >= 2 && trimmed[0] == '<' && hasPartialOMLXHTMLMarker(trimmed) {
		return true
	}
	return false
}

func findOMLXHTMLCommentEnd(afterOpen []byte) (int, bool) {
	stdIdx := bytes.Index(afterOpen, []byte("-->"))
	bangIdx := bytes.Index(afterOpen, []byte("--!>"))
	switch {
	case stdIdx < 0 && bangIdx < 0:
		return 0, false
	case stdIdx >= 0 && (bangIdx < 0 || stdIdx <= bangIdx):
		return stdIdx + 3, true
	default:
		return bangIdx + 4, true
	}
}

func hasCaseInsensitiveHTMLDoctypePrefix(buf []byte) bool {
	const doctypePrefix = "<!doctype"
	if len(buf) < len(doctypePrefix) || !strings.EqualFold(string(buf[:len(doctypePrefix)]), doctypePrefix) {
		return false
	}
	rest := buf[len(doctypePrefix):]
	if len(rest) > 0 && rest[0] == '>' {
		return true
	}
	ws := 0
	for ws < len(rest) && isOMLXHTMLWhitespace(rest[ws]) {
		ws++
	}
	if ws == 0 {
		return false
	}
	rest = rest[ws:]
	for _, rootToken := range []string{"html", "xhtml"} {
		if len(rest) < len(rootToken) || !strings.EqualFold(string(rest[:len(rootToken)]), rootToken) {
			continue
		}
		if len(rest) == len(rootToken) {
			return true
		}
		next := rest[len(rootToken)]
		if next == '>' || next == '[' || isOMLXHTMLWhitespace(next) {
			return true
		}
	}
	return false
}

func hasCaseInsensitiveHTMLTag(buf []byte) bool {
	if len(buf) < 2 || buf[0] != '<' {
		return false
	}
	for _, tag := range omlxHTMLTagNames {
		if hasCaseInsensitiveHTMLTagPrefix(buf, "<"+tag) {
			return true
		}
	}
	return false
}

func hasCaseInsensitiveNamespacedXHTMLTag(buf []byte) bool {
	if len(buf) < 7 || buf[0] != '<' || !isASCIIXMLNameStart(buf[1]) {
		return false
	}
	i := 2
	for i < len(buf) && isASCIIXMLNameChar(buf[i]) {
		i++
	}
	if i >= len(buf) || buf[i] != ':' {
		return false
	}
	rest := buf[i+1:]
	const htmlToken = "html"
	if len(rest) < len(htmlToken) || !strings.EqualFold(string(rest[:len(htmlToken)]), htmlToken) {
		return false
	}
	if len(rest) == len(htmlToken) {
		return true
	}
	switch rest[len(htmlToken)] {
	case ' ', '\t', '\r', '\n', '\f', '>', '/':
		return true
	default:
		return false
	}
}

func hasPartialOMLXHTMLMarker(buf []byte) bool {
	if len(buf) < 2 || buf[0] != '<' {
		return false
	}
	const commentOpen = "<!--"
	if len(buf) < len(commentOpen) && bytes.Equal(buf, []byte(commentOpen[:len(buf)])) {
		return true
	}
	const doctypePrefix = "<!doctype"
	if len(buf) <= len(doctypePrefix) && strings.EqualFold(string(buf), doctypePrefix[:len(buf)]) {
		return true
	}
	if len(buf) > len(doctypePrefix) && strings.EqualFold(string(buf[:len(doctypePrefix)]), doctypePrefix) {
		rest := buf[len(doctypePrefix):]
		ws := 0
		for ws < len(rest) && isOMLXHTMLWhitespace(rest[ws]) {
			ws++
		}
		if ws > 0 {
			afterWS := rest[ws:]
			for _, rootToken := range []string{"html", "xhtml"} {
				if len(afterWS) < len(rootToken) && strings.EqualFold(string(afterWS), rootToken[:len(afterWS)]) {
					return true
				}
			}
		}
	}
	for _, tag := range omlxHTMLTagNames {
		tagPrefix := "<" + tag
		if len(buf) < len(tagPrefix) && strings.EqualFold(string(buf), tagPrefix[:len(buf)]) {
			return true
		}
	}
	if isASCIIXMLNameStart(buf[1]) {
		i := 2
		for i < len(buf) && isASCIIXMLNameChar(buf[i]) {
			i++
		}
		if i < len(buf) && buf[i] == ':' {
			afterColon := buf[i+1:]
			const htmlToken = "html"
			if len(afterColon) < len(htmlToken) && strings.EqualFold(string(afterColon), htmlToken[:len(afterColon)]) {
				return true
			}
		}
	}
	return false
}

func isASCIIXMLNameStart(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || b == '_'
}

func isASCIIXMLNameChar(b byte) bool {
	return isASCIIXMLNameStart(b) || (b >= '0' && b <= '9') || b == '-' || b == '.'
}

func isOMLXHTMLWhitespace(b byte) bool {
	switch b {
	case ' ', '\t', '\r', '\n', '\f':
		return true
	default:
		return false
	}
}

func hasCaseInsensitiveHTMLTagPrefix(buf []byte, prefix string) bool {
	if len(buf) < len(prefix) || !strings.EqualFold(string(buf[:len(prefix)]), prefix) {
		return false
	}
	if len(buf) == len(prefix) {
		return true
	}
	switch buf[len(prefix)] {
	case ' ', '\t', '\r', '\n', '\f', '>', '/':
		return true
	default:
		return false
	}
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

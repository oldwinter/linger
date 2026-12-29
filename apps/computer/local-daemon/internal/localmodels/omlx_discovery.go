package localmodels

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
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

	omlxRuntimeDescriptorFilename = "omlx-runtime.json"
	omlxManagedAPIKeyFilename     = "omlx-api-key" //nolint:gosec // G101: filename constant, not a credential
	omlxAppBundleCLIPath          = "/Applications/oMLX.app/Contents/MacOS/omlx-cli"
)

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
		canonicalExplicitURL := canonicalOMLXLoopbackURL(rawURL)
		if canonicalExplicitURL == "" {
			return OMLXDiscoveryResult{}, errors.New("explicit oMLX base URL must be a direct loopback HTTP URL with an explicit port")
		}
		backend, err := NewOMLXBackend(OMLXConfig{
			BaseURL:               canonicalExplicitURL,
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

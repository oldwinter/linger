package localmodels

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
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
	defaultOMLXAttachProbeTimeout = 300 * time.Millisecond
	maxOMLXUserSettingsBytes      = 256 << 10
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
//     ~/.omlx/settings.json (300ms /health probe; never killed on Close).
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
				probeTimeout := opts.ProbeTimeout
				if probeTimeout <= 0 {
					probeTimeout = defaultOMLXAttachProbeTimeout
				}
				if probeOMLXHealthLoopback(ctx, candidateURL, probeTimeout, opts.HTTPClient) {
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
				}
			}
		}
	}

	// Tier 3: Optional managed isolated `serve --headless` subprocess.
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
	if configured := strings.TrimSpace(configuredPath); configured != "" {
		return resolveSingleExecutable(configured, pathEnv)
	}
	if appCLI := strings.TrimSpace(appBundleCLI); appCLI != "" {
		if isRegularFile(appCLI) {
			return appCLI
		}
	}
	if home := strings.TrimSpace(homeDir); home != "" {
		wrapper := filepath.Join(home, ".omlx", "bin", "omlx")
		if isRegularFile(wrapper) {
			return wrapper
		}
	}
	for _, candidate := range []string{"omlx-cli", "omlx"} {
		if found := lookupInPath(candidate, pathEnv); found != "" {
			return found
		}
	}
	return ""
}

func resolveSingleExecutable(candidate, pathEnv string) string {
	if strings.ContainsAny(candidate, "\x00\r\n;|&$`<>") {
		return ""
	}
	for _, seg := range strings.Split(filepath.ToSlash(candidate), "/") {
		if seg == ".." {
			return ""
		}
	}
	if filepath.IsAbs(candidate) {
		if isRegularFile(candidate) {
			return filepath.Clean(candidate)
		}
		return ""
	}
	if strings.HasPrefix(candidate, "-") {
		return ""
	}
	return lookupInPath(candidate, pathEnv)
}

func lookupInPath(name, pathEnv string) string {
	if strings.TrimSpace(pathEnv) == "" {
		return ""
	}
	for _, dir := range filepath.SplitList(pathEnv) {
		if dir == "" {
			continue
		}
		full := filepath.Join(dir, name)
		if isOMLXExecutableFile(full) {
			return full
		}
		if runtime.GOOS == "windows" {
			for _, ext := range []string{".exe", ".cmd", ".bat"} {
				if isRegularFile(full + ext) {
					return full + ext
				}
			}
		}
	}
	if pathEnv == os.Getenv("PATH") {
		if found, err := exec.LookPath(name); err == nil {
			return found
		}
	}
	return ""
}

func isRegularFile(path string) bool {
	info, err := os.Stat(path)
	return err == nil && !info.IsDir()
}

func isOMLXExecutableFile(path string) bool {
	info, err := os.Stat(path)
	if err != nil || info.IsDir() {
		return false
	}
	if runtime.GOOS == "windows" {
		return true
	}
	return info.Mode()&0o111 != 0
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

func probeOMLXHealthLoopback(ctx context.Context, baseURL string, timeout time.Duration, baseClient *http.Client) bool {
	endpoint := strings.TrimRight(baseURL, "/") + "/health"
	if validatedLoopbackURL(endpoint) == "" {
		return false
	}
	probeCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	client := wrapOneShotDirectLoopbackHTTPClient(baseClient, timeout)
	defer closeOwnedHTTPTransport(client)
	req, err := http.NewRequestWithContext(probeCtx, http.MethodGet, endpoint, nil)
	if err != nil {
		return false
	}
	ApplyOMLXCacheStoreOffHeader(req.Header)
	resp, err := client.Do(req)
	if err != nil {
		return false
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	_ = resp.Body.Close()
	return resp.StatusCode == http.StatusOK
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
